"""Phase 15: "Continue with KYUUCON" SSO (KYUUCON 2026 SSO API Spec, Draft v1.0).

OAuth 2.0 + OpenID Connect, Authorization Code + PKCE (S256), RallyPOS as a
CONFIDENTIAL client, RS256 id_tokens verified against KYUUCON's JWKS.

    browser -> GET /api/auth/kyuucon/start
            -> KYUUCON /oauth/authorize (state, code_challenge, nonce)
            -> GET /api/auth/kyuucon/callback?code&state
               server: consume state (single use, 5 min), POST /v1/oauth/token
                       with client_secret + code_verifier, verify id_token,
                       GET /v1/oauth/userinfo
            -> SPA /auth/kyuucon/complete#login_ticket=... | #onboarding_token=...

Accounts are matched by KYUUCON `sub` ONLY. Email is used once, to link an
existing account, and only when KYUUCON says it is verified.

Mock mode (APP_ENV=development + KYUUCON_SSO_MODE=mock) replaces only the
browser-facing authorize screen and KYUUCON's servers: the token, JWKS and
userinfo calls go through exactly the same code as live mode, answered by an
in-process MockKyuuconProvider (which itself checks client_secret, PKCE and
redirect_uri and signs RS256 id_tokens with an ephemeral key).

Never logged: the authorization `code`, access/id tokens, the client secret,
the PKCE verifier or the onboarding / login tickets.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import re
import secrets
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlencode, urlsplit

import httpx
import jwt
from psycopg import Connection, errors as pg_errors

from ..config import KyuuconSsoSettings, settings

logger = logging.getLogger("rallypos.kyuucon_sso")

STATE_TTL = timedelta(minutes=5)
ONBOARDING_TTL = timedelta(minutes=10)
LOGIN_TICKET_TTL = timedelta(minutes=2)
JWKS_CACHE_SECONDS = 600
HTTP_TIMEOUT_SECONDS = 10.0
ID_TOKEN_LEEWAY_SECONDS = 60

ONBOARDING_AUDIENCE = "rallypos:kyuucon-onboarding"
LOGIN_TICKET_AUDIENCE = "rallypos:kyuucon-login"
# Accounts created through KYUUCON have no local password.
KYUUCON_PASSWORD_SENTINEL = "OAUTH_KYUUCON"
# Address stored when KYUUCON gives no usable (verified, unused) email.
SYNTHETIC_EMAIL_DOMAIN = "sso.kyuucon.invalid"

MIGRATION_013_MISSING = (
    "KYUUCON sign-in is not available yet: apply sql/migrations/013_phase15_kyuucon_sso.sql."
)
SSO_DISABLED_MESSAGE = "KYUUCON sign-in is not enabled on this server."
STATE_INVALID_MESSAGE = "This KYUUCON sign-in link has expired or was already used. Please try again."
SSO_FAILED_MESSAGE = "KYUUCON sign-in failed. Please try again."
ONBOARDING_INVALID_MESSAGE = "Your KYUUCON sign-in expired. Please continue with KYUUCON again."
TICKET_INVALID_MESSAGE = "This sign-in link has expired or was already used. Please sign in again."

_SUB_RE = re.compile(r"^[A-Za-z0-9_.:\-]{1,255}$")


class SsoError(Exception):
    """A user-facing KYUUCON sign-in failure (safe to show; never has secrets)."""

    def __init__(self, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


class SsoMigrationMissing(SsoError):
    def __init__(self) -> None:
        super().__init__(MIGRATION_013_MISSING, status_code=503)


# ============================================================================
# PKCE (RFC 7636) & random values
# ============================================================================


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def generate_code_verifier() -> str:
    """43-128 chars from the unreserved set (RFC 7636 4.1): 64 random bytes -> 86 chars."""
    return _b64url(secrets.token_bytes(64))


def code_challenge_s256(code_verifier: str) -> str:
    """code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))."""
    return _b64url(hashlib.sha256(code_verifier.encode("ascii")).digest())


_VERIFIER_RE = re.compile(r"^[A-Za-z0-9\-._~]{43,128}$")


def pkce_matches(code_verifier: str, code_challenge: str) -> bool:
    if not code_verifier or not code_challenge or not _VERIFIER_RE.fullmatch(code_verifier):
        return False
    return hmac.compare_digest(code_challenge_s256(code_verifier), code_challenge)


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
    def code_challenge(self) -> str:
        return code_challenge_s256(self.code_verifier)


def create_login_state(
    conn: Connection[dict[str, Any]], redirect_to: str | None, *, now: datetime | None = None
) -> LoginState:
    now = now or datetime.now(timezone.utc)
    login = LoginState(
        state=secrets.token_urlsafe(32),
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
    if not hmac.compare_digest(str(claims.get("nonce", "")), nonce):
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


def issue_onboarding_token(identity: KyuuconIdentity, *, now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    payload = {
        "aud": ONBOARDING_AUDIENCE,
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


def issue_login_ticket(user_id: Any, *, now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    payload = {
        "aud": LOGIN_TICKET_AUDIENCE,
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


def synthetic_email(sub: str) -> str:
    local = re.sub(r"[^a-z0-9._-]", "-", sub.lower())[:60] or "user"
    return f"{local}@{SYNTHETIC_EMAIL_DOMAIN}"


def resolve_account(conn: Connection[dict[str, Any]], identity: KyuuconIdentity) -> Resolution:
    """1. kyuucon_sub known -> that account (even if its email changed since).
    2. New sub + VERIFIED email of an account not yet linked -> link and sign in.
    3. Otherwise -> onboarding (pick a unique display name first).
    An unverified email that matches an account is never linked."""
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM public.users WHERE kyuucon_sub = %s LIMIT 1", (identity.sub,))
                user = cur.fetchone()
                if user:
                    return Resolution(kind="session", user=user)
                if identity.email and identity.email_verified:
                    cur.execute(
                        """
                        UPDATE public.users
                        SET kyuucon_sub = %s, updated_at = NOW()
                        WHERE id = (
                            SELECT id FROM public.users
                            WHERE LOWER(email) = %s AND kyuucon_sub IS NULL
                            ORDER BY created_at, id
                            LIMIT 1
                            FOR UPDATE
                        )
                        RETURNING *
                        """,
                        (identity.sub, identity.email),
                    )
                    linked = cur.fetchone()
                    if linked:
                        logger.info("Linked KYUUCON account to existing RallyPOS user %s", linked["id"])
                        return Resolution(kind="session", user=linked, linked_existing=True)
    except pg_errors.UndefinedColumn as exc:
        raise SsoMigrationMissing() from exc
    except pg_errors.UniqueViolation:
        # Lost a race: the same sub was just linked by a parallel callback.
        conn.rollback()
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM public.users WHERE kyuucon_sub = %s LIMIT 1", (identity.sub,))
            user = cur.fetchone()
        if user:
            return Resolution(kind="session", user=user)
        raise SsoError(SSO_FAILED_MESSAGE, status_code=409)
    return Resolution(kind="onboarding", onboarding_token=issue_onboarding_token(identity))


def email_for_new_account(cur: Any, claims: dict[str, Any]) -> str:
    """The KYUUCON email only when verified and not used by another account.
    An unverified address is never stored: a later verified sign-in could
    otherwise link to an account somebody else controls."""
    email = claims.get("email")
    if isinstance(email, str) and email and claims.get("email_verified") is True:
        cur.execute("SELECT 1 FROM public.users WHERE LOWER(email) = %s LIMIT 1", (email.lower(),))
        if cur.fetchone() is None:
            return email.lower()
    return synthetic_email(str(claims["sub"]))


# ============================================================================
# MOCK KYUUCON (development only)
# ============================================================================


@dataclass(frozen=True)
class MockAccount:
    sub: str
    name: str
    email: str
    email_verified: bool
    hint: str


MOCK_ACCOUNTS: tuple[MockAccount, ...] = (
    MockAccount(
        sub="ks_mock_akira_kazama",
        name="Akira Kazama",
        email="akira.kazama@kyuucon.example",
        email_verified=True,
        hint="New to RallyPOS: picks a display name once.",
    ),
    MockAccount(
        sub="ks_mock_sora_aoi",
        name="Sora Aoi",
        email="sora.aoi@demo.id",
        email_verified=True,
        hint="Verified email of an existing RallyPOS account: links and signs in.",
    ),
    MockAccount(
        sub="ks_mock_unverified_nadia",
        name="Nadia (unverified email)",
        email="nadia.putri@demo.id",
        email_verified=False,
        hint="Unverified email matching an account: NOT linked (takeover guard).",
    ),
)


@dataclass
class _MockGrant:
    client_id: str
    redirect_uri: str
    code_challenge: str
    nonce: str
    account: MockAccount
    expires_at: float


class MockKyuuconProvider:
    """In-process KYUUCON look-alike: authorize codes, /v1/oauth/token (checks
    client_secret, redirect_uri and PKCE S256), RS256 id_tokens, JWKS, userinfo."""

    CODE_TTL = 60.0
    ACCESS_TTL = 15 * 60.0

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._codes: dict[str, _MockGrant] = {}
        self._access: dict[str, tuple[MockAccount, float]] = {}
        self._private_key: Any = None
        self.kid = "mock-" + uuid.uuid4().hex[:8]

    def _key(self) -> Any:
        if self._private_key is None:
            from cryptography.hazmat.primitives.asymmetric import rsa

            self._private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        return self._private_key

    def jwks(self) -> dict[str, Any]:
        jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self._key().public_key()))
        jwk.update({"kid": self.kid, "use": "sig", "alg": "RS256"})
        return {"keys": [jwk]}

    def issue_code(
        self, *, client_id: str, redirect_uri: str, code_challenge: str, nonce: str, account: MockAccount
    ) -> str:
        code = "mock_code_" + secrets.token_urlsafe(24)
        with self._lock:
            now = time.monotonic()
            self._codes = {c: g for c, g in self._codes.items() if g.expires_at > now}
            self._codes[code] = _MockGrant(
                client_id=client_id,
                redirect_uri=redirect_uri,
                code_challenge=code_challenge,
                nonce=nonce,
                account=account,
                expires_at=now + self.CODE_TTL,
            )
        return code

    def handle(self, request: httpx.Request) -> httpx.Response:
        sso = settings.kyuucon_sso
        path = request.url.path
        if str(request.url).split("?", 1)[0] == sso.jwks_url or path.endswith("/jwks.json"):
            return httpx.Response(200, json=self.jwks())
        if request.method == "POST" and path.endswith("/oauth/token"):
            return self._token(request, sso)
        if request.method == "GET" and path.endswith("/oauth/userinfo"):
            return self._userinfo(request)
        return httpx.Response(404, json={"error": "not_found"})

    def _token(self, request: httpx.Request, sso: KyuuconSsoSettings) -> httpx.Response:
        from urllib.parse import parse_qs

        form = {k: v[0] for k, v in parse_qs(request.content.decode("utf-8")).items()}
        if form.get("grant_type") != "authorization_code":
            return httpx.Response(400, json={"error": "unsupported_grant_type"})
        if form.get("client_id") != sso.client_id or not hmac.compare_digest(
            form.get("client_secret", ""), sso.client_secret
        ):
            return httpx.Response(401, json={"error": "invalid_client"})
        with self._lock:
            grant = self._codes.pop(form.get("code", ""), None)  # single use
        if grant is None or grant.expires_at <= time.monotonic():
            return httpx.Response(400, json={"error": "invalid_grant"})
        if grant.client_id != form.get("client_id") or grant.redirect_uri != form.get("redirect_uri"):
            return httpx.Response(400, json={"error": "invalid_grant"})
        if not pkce_matches(form.get("code_verifier", ""), grant.code_challenge):
            return httpx.Response(400, json={"error": "invalid_grant", "error_description": "PKCE verification failed"})

        now = int(time.time())
        account = grant.account
        access_token = "mock_at_" + secrets.token_urlsafe(24)
        with self._lock:
            self._access[access_token] = (account, time.monotonic() + self.ACCESS_TTL)
        id_token = jwt.encode(
            {
                "iss": sso.issuer,
                "aud": sso.client_id,
                "sub": account.sub,
                "iat": now,
                "exp": now + 900,
                "nonce": grant.nonce,
                "name": account.name,
                "email": account.email,
                "email_verified": account.email_verified,
            },
            self._key(),
            algorithm="RS256",
            headers={"kid": self.kid},
        )
        return httpx.Response(
            200,
            json={"access_token": access_token, "token_type": "Bearer", "expires_in": 900, "id_token": id_token},
        )

    def _userinfo(self, request: httpx.Request) -> httpx.Response:
        auth = request.headers.get("authorization", "")
        token = auth[7:] if auth.lower().startswith("bearer ") else ""
        with self._lock:
            entry = self._access.get(token)
        if entry is None or entry[1] <= time.monotonic():
            return httpx.Response(401, json={"error": "invalid_token"})
        account = entry[0]
        return httpx.Response(
            200,
            json={
                "sub": account.sub,
                "name": account.name,
                "email": account.email,
                "email_verified": account.email_verified,
            },
        )


mock_provider = MockKyuuconProvider()


def mock_account_from_form(name: str, email: str, verified: bool) -> MockAccount:
    """A custom mock KYUUCON account typed on the mock screen (stable sub per email)."""
    clean_name = re.sub(r"\s+", " ", name).strip()[:80] or "KYUUCON Fan"
    clean_email = email.strip().lower()[:254]
    if "@" not in clean_email:
        raise SsoError("Enter an email for the mock KYUUCON account.")
    digest = hashlib.sha256(clean_email.encode()).hexdigest()[:16]
    return MockAccount(
        sub=f"ks_mock_{digest}",
        name=clean_name,
        email=clean_email,
        email_verified=verified,
        hint="Custom mock account",
    )
