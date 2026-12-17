"""Mock KYUUCON (development only: APP_ENV=development + KYUUCON_SSO_MODE=mock).

An in-process look-alike of KYUUCON's servers: authorize codes,
/v1/oauth/token (checks client_secret, redirect_uri and PKCE S256), RS256
id_tokens signed with an ephemeral key, JWKS and userinfo. The SSO service
talks to it through httpx.MockTransport, so the live code path is exercised.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs

import httpx
import jwt

from ...config import KyuuconSsoSettings, settings
from .errors import SsoError
from .pkce import pkce_matches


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
