from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

# Load backend/.env if present
_BACKEND_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(_BACKEND_ROOT / ".env")


def _parse_cors_origins(raw: str) -> list[str]:
    origins = [item.strip().rstrip("/") for item in raw.split(",") if item.strip()]
    if not origins:
        origins = ["http://localhost:5173"]

    # Dev convenience: if localhost:5173 is enabled, also allow Vite port 3000 & 127.0.0.1
    if "http://localhost:5173" in origins:
        for extra in (
            "http://127.0.0.1:5173",
            "http://localhost:3000",
            "http://127.0.0.1:3000",
        ):
            if extra not in origins:
                origins.append(extra)
    return origins


# Environments where developer conveniences (weak JWT secret, demo sign-in) may
# be switched on. Anything else, including a missing APP_ENV, is treated as a
# real deployment and fails closed.
_DEV_ENVS = frozenset({"development", "dev", "local", "test"})
_PRODUCTION_ENVS = frozenset({"production", "prod"})
_TRUTHY = frozenset({"1", "true", "yes", "on"})

DEFAULT_JWT_SECRET = "change-me-in-production"
MIN_JWT_SECRET_LENGTH = 32


class InsecureConfigError(RuntimeError):
    """Raised at startup when a deployment would run with unsafe settings."""


def _env_flag(name: str) -> bool:
    return os.getenv(name, "").strip().lower() in _TRUTHY


def _check_jwt_secret(secret: str, app_env: str) -> None:
    weak = not secret or secret == DEFAULT_JWT_SECRET or len(secret) < MIN_JWT_SECRET_LENGTH
    if weak and app_env not in _DEV_ENVS:
        raise InsecureConfigError(
            f"JWT_SECRET is missing, the shipped default, or shorter than {MIN_JWT_SECRET_LENGTH} "
            "characters. Anyone could forge session tokens with it. Set a long random value, e.g. "
            "python -c \"import secrets; print(secrets.token_urlsafe(48))\". "
            "(A weak secret is only tolerated with APP_ENV=development.)"
        )


KYUUCON_SSO_DEFAULTS = {
    "issuer": "https://kyuucon-api.jagadsaga.group",
    "discovery_url": "https://kyuucon-api.jagadsaga.group/.well-known/openid-configuration",
    "jwks_url": "https://kyuucon-api.jagadsaga.group/.well-known/jwks.json",
    "authorize_url": "https://kyuucon.jagadsaga.group/oauth/authorize",
    "token_url": "https://kyuucon-api.jagadsaga.group/v1/oauth/token",
    "userinfo_url": "https://kyuucon-api.jagadsaga.group/v1/oauth/userinfo",
    "scopes": "openid profile email",
}


@dataclass(frozen=True)
class KyuuconSsoSettings:
    """Phase 15: "Continue with KYUUCON" (OAuth 2.0 + OIDC, Authorization Code + PKCE).

    `client_secret` is only ever sent server-to-server to the token endpoint.
    It is excluded from repr so a stray log line can never print it.
    """

    enabled_flag: bool
    mode: str  # "live" | "mock"
    client_id: str
    client_secret: str = field(repr=False)
    redirect_uri: str
    scopes: str
    issuer: str
    discovery_url: str
    jwks_url: str
    authorize_url: str
    token_url: str
    userinfo_url: str
    # Where the browser lands after the callback (the SPA origin).
    frontend_url: str
    app_env: str

    @property
    def mock_allowed(self) -> bool:
        # The built-in mock KYUUCON is a development tool only.
        return self.mode == "mock" and self.app_env in _DEV_ENVS

    @property
    def enabled(self) -> bool:
        if not self.enabled_flag:
            return False
        if self.mode == "mock":
            return self.mock_allowed and bool(self.redirect_uri)
        if self.mode == "live":
            return bool(self.client_id and self.client_secret and self.redirect_uri)
        return False


def _load_kyuucon_sso(app_env: str, cors_origins: list[str]) -> KyuuconSsoSettings:
    def env(name: str, default: str = "") -> str:
        return os.getenv(name, default).strip()

    mode = env("KYUUCON_SSO_MODE", "live").lower()
    if mode not in {"live", "mock"}:
        mode = "live"
    return KyuuconSsoSettings(
        enabled_flag=_env_flag("KYUUCON_SSO_ENABLED"),
        mode=mode,
        client_id=env("KYUUCON_SSO_CLIENT_ID", "rallypos-mock-client" if mode == "mock" else ""),
        client_secret=env("KYUUCON_SSO_CLIENT_SECRET", "rallypos-mock-secret" if mode == "mock" else ""),
        redirect_uri=env("KYUUCON_SSO_REDIRECT_URI", "http://localhost:8000/api/auth/kyuucon/callback"),
        scopes=env("KYUUCON_SSO_SCOPES") or KYUUCON_SSO_DEFAULTS["scopes"],
        issuer=env("KYUUCON_SSO_ISSUER") or KYUUCON_SSO_DEFAULTS["issuer"],
        discovery_url=env("KYUUCON_SSO_DISCOVERY_URL") or KYUUCON_SSO_DEFAULTS["discovery_url"],
        jwks_url=env("KYUUCON_SSO_JWKS_URL") or KYUUCON_SSO_DEFAULTS["jwks_url"],
        authorize_url=env("KYUUCON_SSO_AUTHORIZE_URL") or KYUUCON_SSO_DEFAULTS["authorize_url"],
        token_url=env("KYUUCON_SSO_TOKEN_URL") or KYUUCON_SSO_DEFAULTS["token_url"],
        userinfo_url=env("KYUUCON_SSO_USERINFO_URL") or KYUUCON_SSO_DEFAULTS["userinfo_url"],
        frontend_url=(env("FRONTEND_URL") or (cors_origins[0] if cors_origins else "http://localhost:5173")).rstrip("/"),
        app_env=app_env,
    )


@dataclass(frozen=True)
class Settings:
    app_env: str
    database_url: str
    jwt_secret: str
    jwt_algorithm: str
    jwt_expire_minutes: int
    cors_origins: list[str]
    pos_cooldown_seconds: int
    # POST /api/auth/demo and the seeded DEMO_HASH_* / DEMO_PW_* passwords.
    # Off unless ALLOW_DEMO_LOGIN=1 in a development APP_ENV; never in production.
    demo_login_enabled: bool
    kyuucon_sso: KyuuconSsoSettings

    @property
    def is_production(self) -> bool:
        return self.app_env in _PRODUCTION_ENVS


def load_settings() -> Settings:
    database_url = os.getenv(
        "DATABASE_URL",
        "postgresql://postgres:postgres@localhost:5432/rallypos",
    ).strip()
    app_env = os.getenv("APP_ENV", "").strip().lower() or "unset"
    jwt_secret = os.getenv("JWT_SECRET", "").strip()
    _check_jwt_secret(jwt_secret, app_env)
    if not jwt_secret:
        jwt_secret = DEFAULT_JWT_SECRET
    cors_raw = os.getenv("CORS_ORIGINS", "http://localhost:5173").strip()
    cooldown = int(os.getenv("POS_COOLDOWN_SECONDS", "10"))
    expire_minutes = int(os.getenv("JWT_EXPIRE_MINUTES", str(60 * 24 * 7)))

    cors_origins = _parse_cors_origins(cors_raw)
    return Settings(
        app_env=app_env,
        database_url=database_url,
        jwt_secret=jwt_secret,
        jwt_algorithm="HS256",
        jwt_expire_minutes=expire_minutes,
        cors_origins=cors_origins,
        pos_cooldown_seconds=max(0, cooldown),
        demo_login_enabled=app_env in _DEV_ENVS and _env_flag("ALLOW_DEMO_LOGIN"),
        kyuucon_sso=_load_kyuucon_sso(app_env, cors_origins),
    )


settings = load_settings()
