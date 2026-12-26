"""Phase 15: "Continue with KYUUCON" SSO (KYUUCON 2026 SSO API Spec, Draft v1.0).

OAuth 2.0 + OpenID Connect, Authorization Code + PKCE (S256), RallyPOS as a
CONFIDENTIAL client, RS256 id_tokens verified against KYUUCON's JWKS.

    browser -> POST /api/auth/kyuucon/start (with this browser's secret)
            -> KYUUCON /oauth/authorize (state, code_challenge, nonce)
            -> GET /api/auth/kyuucon/callback?code&state
               server: consume state (single use, 5 min), POST /v1/oauth/token
                       with client_secret + code_verifier, verify id_token,
                       GET /v1/oauth/userinfo
            -> SPA /auth/kyuucon/complete#login_ticket=... | #onboarding_token=...
            -> POST /session or /complete (with the same browser secret)

Bound to one browser: a hash of the secret travels inside `state` and then in
the ticket, and the ticket is worthless without the secret itself. Without it
an attacker could send a victim the last link of the attacker's own sign-in
and have them work (and sell) inside the attacker's account.

Accounts are matched by KYUUCON `sub` ONLY. Email is used once, to link an
existing account, and only when KYUUCON says it is verified. Linking removes
the account's password and ends its sessions: RallyPOS never checked who typed
that email at registration, KYUUCON did.

Mock mode (APP_ENV=development + KYUUCON_SSO_MODE=mock) replaces only the
browser-facing authorize screen and KYUUCON's servers: the token, JWKS and
userinfo calls go through exactly the same code as live mode, answered by an
in-process MockKyuuconProvider (which itself checks client_secret, PKCE and
redirect_uri and signs RS256 id_tokens with an ephemeral key).

Never logged: the authorization `code`, access/id tokens, the client secret,
the PKCE verifier or the onboarding / login tickets.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import re
import secrets
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlencode, urlsplit

import httpx
import jwt
from psycopg import Connection, errors as pg_errors

from ...config import KyuuconSsoSettings, settings
from .. import users_repo
from ..tokens import end_other_sessions
from .errors import (
    MIGRATION_013_MISSING,
    ONBOARDING_INVALID_MESSAGE,
    SSO_DISABLED_MESSAGE,
    SSO_FAILED_MESSAGE,
    STATE_INVALID_MESSAGE,
    TICKET_INVALID_MESSAGE,
    SsoError,
    SsoMigrationMissing,
)
from .mock_provider import mock_provider
from .pkce import code_challenge_s256, generate_code_verifier, pkce_matches

__all__ = [
    # Re-exported so callers and tests can use the service as one namespace.
    "MIGRATION_013_MISSING",
    "ONBOARDING_INVALID_MESSAGE",
    "SSO_DISABLED_MESSAGE",
    "SSO_FAILED_MESSAGE",
    "STATE_INVALID_MESSAGE",
    "TICKET_INVALID_MESSAGE",
    "SsoError",
    "SsoMigrationMissing",
    "code_challenge_s256",
    "generate_code_verifier",
    "pkce_matches",
]

logger = logging.getLogger("rallypos.kyuucon_sso")

STATE_TTL = timedelta(minutes=5)
ONBOARDING_TTL = timedelta(minutes=360)
LOGIN_TICKET_TTL = timedelta(minutes=2)
JWKS_CACHE_SECONDS = 600
HTTP_TIMEOUT_SECONDS = 10.0
ID_TOKEN_LEEWAY_SECONDS = 60

ONBOARDING_AUDIENCE = "rallypos:kyuucon-onboarding"
LOGIN_TICKET_AUDIENCE = "rallypos:kyuucon-login"
# Accounts created through KYUUCON have no local password.
KYUUCON_PASSWORD_SENTINEL = "OAUTH_KYUUCON"

_SUB_RE = re.compile(r"^[A-Za-z0-9_.:\-]{1,255}$")


def safe_redirect_path(raw: str | None) -> str:
    """A same-app path only ("/claim/abc"), never another origin ("//evil", "http:...")."""
    if not raw:
        return "/events"
    value = raw.strip()
    if (
        not value.startswith("/")
        or value.startswith("//")
        or "\\" in value
        or len(value) > 512
        or any(ord(c) < 32 for c in value)
    ):
        return "/events"
    return value


# ============================================================================
# SINGLE-USE STATE STORE (public.oauth_states)
# ============================================================================


@dataclass(frozen=True)
class LoginState:
    state: str
    code_verifier: str = field(repr=False)
    nonce: str
    redirect_to: str

    @property
    def browser_hash(self) -> str:
        """Stored inside `state`: whatever KYUUCON echoes was looked up as a whole."""
        return self.state.partition(".")[2]

    @property
    def code_challenge(self) -> str:
        return code_challenge_s256(self.code_verifier)


def browser_hash(browser_secret: str) -> str:
    return code_challenge_s256(browser_secret)


def require_same_browser(claims: dict[str, Any], browser_secret: str, message: str) -> None:
    """401 unless this ticket belongs to a sign-in that this browser started."""
    expected = str(claims.get("browser") or "")
    if not expected or not hmac.compare_digest(browser_hash(browser_secret).encode(), expected.encode()):
        raise SsoError(message, status_code=401)


def create_login_state(
    conn: Connection[dict[str, Any]],
    redirect_to: str | None,
    *,
    browser_secret: str,
    now: datetime | None = None,
) -> LoginState:
    now = now or datetime.now(timezone.utc)
    login = LoginState(
        state=f"{secrets.token_urlsafe(32)}.{browser_hash(browser_secret)}",
        code_verifier=generate_code_verifier(),
        nonce=secrets.token_urlsafe(24),
        redirect_to=safe_redirect_path(redirect_to),
    )
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute("DELETE FROM public.oauth_states WHERE expires_at < %s", (now,))
                cur.execute(
                    """
                    INSERT INTO public.oauth_states
                        (state, provider, code_verifier, nonce, redirect_to, created_at, expires_at)
                    VALUES (%s, 'kyuucon', %s, %s, %s, %s, %s)
                    """,
                    (login.state, login.code_verifier, login.nonce, login.redirect_to, now, now + STATE_TTL),
                )
    except pg_errors.UndefinedTable as exc:
        raise SsoMigrationMissing() from exc
    return login


def consume_login_state(
    conn: Connection[dict[str, Any]], state: str | None, *, now: datetime | None = None
) -> LoginState:
    """Delete-and-return: a state works once. Missing, unknown, replayed or
    expired states raise SsoError (CSRF protection)."""
    now = now or datetime.now(timezone.utc)
    if not state or len(state) > 128:
        raise SsoError(STATE_INVALID_MESSAGE)
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    "DELETE FROM public.oauth_states WHERE state = %s AND provider = 'kyuucon' RETURNING *",
                    (state,),
                )
                row = cur.fetchone()
    except pg_errors.UndefinedTable as exc:
        raise SsoMigrationMissing() from exc
    if not row or row["expires_at"] <= now:
        raise SsoError(STATE_INVALID_MESSAGE)
    return LoginState(
        state=row["state"],
        code_verifier=row["code_verifier"],
        nonce=row["nonce"],
        redirect_to=safe_redirect_path(row["redirect_to"]),
    )


# ============================================================================
# AUTHORIZE URL
# ============================================================================


def mock_authorize_url(sso: KyuuconSsoSettings) -> str:
    parts = urlsplit(sso.redirect_uri)
    return f"{parts.scheme}://{parts.netloc}/api/auth/kyuucon/mock/authorize"


def build_authorize_url(sso: KyuuconSsoSettings, login: LoginState) -> str:
    params = {
        "response_type": "code",
        "client_id": sso.client_id,
        "redirect_uri": sso.redirect_uri,
        "scope": sso.scopes,
        "state": login.state,
        "code_challenge": login.code_challenge,
        "code_challenge_method": "S256",
        "nonce": login.nonce,
    }
    base = mock_authorize_url(sso) if sso.mode == "mock" else sso.authorize_url
    return f"{base}?{urlencode(params)}"


# ============================================================================
# TOKEN EXCHANGE, id_token VERIFICATION, USERINFO
# ============================================================================


@dataclass(frozen=True)
class KyuuconIdentity:
    sub: str
    name: str | None
    email: str | None
    email_verified: bool


_transport_override: httpx.BaseTransport | None = None


def set_transport_override(transport: httpx.BaseTransport | None) -> None:
    """Tests: answer every KYUUCON call with e.g. httpx.MockTransport."""
    global _transport_override
    _transport_override = transport


def _client(sso: KyuuconSsoSettings) -> httpx.Client:
    transport = _transport_override
    if transport is None and sso.mode == "mock":
        transport = httpx.MockTransport(mock_provider.handle)
    return httpx.Client(
        transport=transport,
        timeout=HTTP_TIMEOUT_SECONDS,
        follow_redirects=False,
        trust_env=False,
        headers={"User-Agent": "RallyPOS-KyuuconSSO/1.0", "Accept": "application/json"},
    )


class _JwksCache:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._keys: dict[str, Any] = {}
        self._url = ""
        self._fetched_at = 0.0

    def clear(self) -> None:
        with self._lock:
            self._keys, self._url, self._fetched_at = {}, "", 0.0

    def _fetch(self, client: httpx.Client, url: str) -> None:
        response = client.get(url)
        if response.status_code != 200:
            raise SsoError(SSO_FAILED_MESSAGE, status_code=502)
        keys: dict[str, Any] = {}
        for jwk in (response.json() or {}).get("keys", []):
            if jwk.get("kty") != "RSA" or jwk.get("use", "sig") != "sig":
                continue
            try:
                keys[str(jwk.get("kid", ""))] = jwt.PyJWK(jwk, algorithm="RS256").key
            except jwt.PyJWKError:
                continue
        self._keys, self._url, self._fetched_at = keys, url, time.monotonic()

    def key_for(self, client: httpx.Client, url: str, kid: str) -> Any:
        with self._lock:
            fresh = self._url == url and time.monotonic() - self._fetched_at < JWKS_CACHE_SECONDS
            if not fresh or kid not in self._keys:
                # Unknown kid: KYUUCON may have rotated keys. Refetch once.
                self._fetch(client, url)
            key = self._keys.get(kid)
        if key is None:
            raise SsoError(SSO_FAILED_MESSAGE, status_code=502)
        return key


jwks_cache = _JwksCache()


def verify_id_token(
    client: httpx.Client, sso: KyuuconSsoSettings, id_token: str, *, nonce: str
) -> dict[str, Any]:
    try:
        header = jwt.get_unverified_header(id_token)
    except jwt.InvalidTokenError as exc:
        raise SsoError(SSO_FAILED_MESSAGE, status_code=502) from exc
    if header.get("alg") != "RS256":
        raise SsoError(SSO_FAILED_MESSAGE, status_code=502)
    key = jwks_cache.key_for(client, sso.jwks_url, str(header.get("kid", "")))
    try:
        claims = jwt.decode(
            id_token,
            key,
            algorithms=["RS256"],
            audience=sso.client_id,
            issuer=sso.issuer,
            leeway=ID_TOKEN_LEEWAY_SECONDS,
            options={"require": ["iss", "aud", "sub", "exp", "iat"]},
        )
    except jwt.InvalidTokenError as exc:
        logger.warning("KYUUCON id_token rejected: %s", type(exc).__name__)
        raise SsoError(SSO_FAILED_MESSAGE, status_code=502) from exc
    if not hmac.compare_digest(str(claims.get("nonce", "")).encode(), nonce.encode()):
        logger.warning("KYUUCON id_token rejected: nonce mismatch")
        raise SsoError(SSO_FAILED_MESSAGE, status_code=502)
    return claims


def _clean_identity(info: dict[str, Any], id_claims: dict[str, Any]) -> KyuuconIdentity:
    sub = str(info.get("sub") or "")
    if not sub or not _SUB_RE.fullmatch(sub) or sub != str(id_claims.get("sub")):
        raise SsoError(SSO_FAILED_MESSAGE, status_code=502)
    name = info.get("name")
    name = re.sub(r"\s+", " ", str(name)).strip()[:120] if isinstance(name, str) else None
    email = info.get("email")
    email = str(email).strip().lower()[:254] if isinstance(email, str) and "@" in email else None
    # Strictly the JSON boolean true (not "true", not 1).
    verified = info.get("email_verified") is True
    return KyuuconIdentity(sub=sub, name=name or None, email=email, email_verified=verified)


def exchange_code(sso: KyuuconSsoSettings, *, code: str, login: LoginState) -> KyuuconIdentity:
    """Server-side code exchange (client_secret + code_verifier), id_token
    check, then userinfo. Returns the KYUUCON identity."""
    if not code or len(code) > 2048:
        raise SsoError(SSO_FAILED_MESSAGE)
    with _client(sso) as client:
        try:
            response = client.post(
                sso.token_url,
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": sso.redirect_uri,
                    "client_id": sso.client_id,
                    "client_secret": sso.client_secret,
                    "code_verifier": login.code_verifier,
                },
                headers={"Content-Type": "application/x-www-form-urlencoded"},
            )
        except httpx.HTTPError as exc:
            logger.warning("KYUUCON token endpoint unreachable: %s", type(exc).__name__)
            raise SsoError(SSO_FAILED_MESSAGE, status_code=502) from exc
        if response.status_code != 200:
            error_code = ""
            try:
                error_code = str((response.json() or {}).get("error", ""))[:64]
            except ValueError:
                pass
            logger.warning("KYUUCON token exchange failed: HTTP %s %s", response.status_code, error_code)
            raise SsoError(SSO_FAILED_MESSAGE, status_code=502)
        try:
            tokens = response.json()
        except ValueError as exc:
            raise SsoError(SSO_FAILED_MESSAGE, status_code=502) from exc
        access_token = str(tokens.get("access_token") or "")
        id_token = str(tokens.get("id_token") or "")
        if not access_token or not id_token:
            raise SsoError(SSO_FAILED_MESSAGE, status_code=502)

        try:
            id_claims = verify_id_token(client, sso, id_token, nonce=login.nonce)
            info_response = client.get(sso.userinfo_url, headers={"Authorization": f"Bearer {access_token}"})
        except httpx.HTTPError as exc:
            logger.warning("KYUUCON JWKS/userinfo unreachable: %s", type(exc).__name__)
            raise SsoError(SSO_FAILED_MESSAGE, status_code=502) from exc
        if info_response.status_code != 200:
            logger.warning("KYUUCON userinfo failed: HTTP %s", info_response.status_code)
            raise SsoError(SSO_FAILED_MESSAGE, status_code=502)
        try:
            info = info_response.json()
        except ValueError as exc:
            raise SsoError(SSO_FAILED_MESSAGE, status_code=502) from exc
    return _clean_identity(info if isinstance(info, dict) else {}, id_claims)


# ============================================================================
# ONBOARDING TOKEN & LOGIN TICKET (signed, short-lived, single use)
# ============================================================================


def _ticket_key(purpose: str) -> bytes:
    # Derived from JWT_SECRET but distinct from the session-token key, and the
    # `aud` claim makes these unusable as session tokens anyway.
    return hmac.new(settings.jwt_secret.encode("utf-8"), f"kyuucon:{purpose}".encode(), hashlib.sha256).digest()


def issue_onboarding_token(identity: KyuuconIdentity, *, browser: str, now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    payload = {
        "aud": ONBOARDING_AUDIENCE,
        "browser": browser,
        "sub": identity.sub,
        "name": identity.name,
        "email": identity.email,
        "email_verified": identity.email_verified,
        "jti": secrets.token_hex(12),
        "iat": int(now.timestamp()),
        "exp": int((now + ONBOARDING_TTL).timestamp()),
    }
    return jwt.encode(payload, _ticket_key("onboarding"), algorithm="HS256")


def decode_onboarding_token(token: str) -> dict[str, Any]:
    try:
        claims = jwt.decode(
            token,
            _ticket_key("onboarding"),
            algorithms=["HS256"],
            audience=ONBOARDING_AUDIENCE,
            options={"require": ["aud", "sub", "jti", "iat", "exp"]},
        )
    except jwt.InvalidTokenError as exc:
        raise SsoError(ONBOARDING_INVALID_MESSAGE, status_code=401) from exc
    if not _SUB_RE.fullmatch(str(claims["sub"])):
        raise SsoError(ONBOARDING_INVALID_MESSAGE, status_code=401)
    return claims


def issue_login_ticket(user_id: Any, *, browser: str, now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    payload = {
        "aud": LOGIN_TICKET_AUDIENCE,
        "browser": browser,
        "sub": str(user_id),
        "jti": secrets.token_hex(12),
        "iat": int(now.timestamp()),
        "exp": int((now + LOGIN_TICKET_TTL).timestamp()),
    }
    return jwt.encode(payload, _ticket_key("login"), algorithm="HS256")


def decode_login_ticket(token: str) -> dict[str, Any]:
    try:
        return jwt.decode(
            token,
            _ticket_key("login"),
            algorithms=["HS256"],
            audience=LOGIN_TICKET_AUDIENCE,
            options={"require": ["aud", "sub", "jti", "iat", "exp"]},
        )
    except jwt.InvalidTokenError as exc:
        raise SsoError(TICKET_INVALID_MESSAGE, status_code=401) from exc


_USED_JTIS: set[str] = set()
_USED_JTIS_LOCK = threading.Lock()


def claim_single_use(conn: Connection[dict[str, Any]], jti: str, exp: int) -> bool:
    """Record `jti` as spent (public.revoked_tokens, migration 010). False when
    it was already spent. Call inside the caller's transaction so a failed
    request (e.g. 409 display name taken) leaves it unspent."""
    key = f"kyuucon:{jti}"
    expires_at = datetime.fromtimestamp(int(exp), tz=timezone.utc)
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.revoked_tokens (jti, user_id, expires_at)
                    VALUES (%s, NULL, %s)
                    ON CONFLICT (jti) DO NOTHING
                    RETURNING jti
                    """,
                    (key, expires_at),
                )
                return cur.fetchone() is not None
    except pg_errors.UndefinedTable:
        # Migration 010 missing: this process's memory is the only record.
        with _USED_JTIS_LOCK:
            if key in _USED_JTIS:
                return False
            _USED_JTIS.add(key)
        return True


# ============================================================================
# ACCOUNT RESOLUTION
# ============================================================================


@dataclass(frozen=True)
class Resolution:
    kind: str  # "session" | "onboarding"
    user: dict[str, Any] | None = None
    onboarding_token: str | None = None
    linked_existing: bool = False


def resolve_account(conn: Connection[dict[str, Any]], identity: KyuuconIdentity, *, browser: str) -> Resolution:
    """1. kyuucon_sub known -> that account (even if its email changed since).
    2. New sub + VERIFIED email of an account not yet linked -> link and sign in.
       Its password stops working and every older session ends: whoever
       registered the address first may not be its owner.
    3. Otherwise -> onboarding (pick a unique display name first).
    An unverified email that matches an account is never linked."""
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                user = users_repo.find_by_kyuucon_sub(cur, identity.sub)
                if user:
                    if (
                        not users_repo.is_email_verified(user)
                        and identity.email_verified
                        and identity.email == str(user["email"]).lower()
                    ):
                        user = users_repo.mark_email_verified(cur, user["id"])
                    return Resolution(kind="session", user=user)
                if identity.email and identity.email_verified:
                    linked = users_repo.link_kyuucon_sub_to_email(
                        cur, identity.sub, identity.email, password_hash=KYUUCON_PASSWORD_SENTINEL
                    )
                    if linked:
                        if not users_repo.is_email_verified(linked):
                            linked = users_repo.mark_email_verified(cur, linked["id"])
                        end_other_sessions(conn, linked["id"], now=datetime.now(timezone.utc))
                        logger.info("Linked KYUUCON account to existing RallyPOS user %s", linked["id"])
                        return Resolution(kind="session", user=linked, linked_existing=True)
    except pg_errors.UndefinedColumn as exc:
        raise SsoMigrationMissing() from exc
    except pg_errors.UniqueViolation:
        # Lost a race: the same sub was just linked by a parallel callback.
        conn.rollback()
        with conn.cursor() as cur:
            user = users_repo.find_by_kyuucon_sub(cur, identity.sub)
        if user:
            return Resolution(kind="session", user=user)
        raise SsoError(SSO_FAILED_MESSAGE, status_code=409)
    return Resolution(kind="onboarding", onboarding_token=issue_onboarding_token(identity, browser=browser))


def verified_email(claims: dict[str, Any]) -> str | None:
    """The address KYUUCON itself verified, if any. Every other one has to be
    confirmed with a RallyPOS code before the account can be used."""
    email = claims.get("email")
    if isinstance(email, str) and email and claims.get("email_verified") is True:
        return email.lower()
    return None
