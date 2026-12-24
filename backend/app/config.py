from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

_BACKEND_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(_BACKEND_ROOT / ".env")

# Environments where developer conveniences (weak JWT secret, demo sign-in) may
# be switched on. Anything else, including a missing APP_ENV, fails closed.
_DEV_ENVS = frozenset({"development", "dev", "local", "test"})
_PRODUCTION_ENVS = frozenset({"production", "prod"})
_TRUTHY = frozenset({"1", "true", "yes", "on"})
_DEV_EXTRA_ORIGINS = (
    "http://127.0.0.1:5173",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
)

DEFAULT_JWT_SECRET = "change-me-in-production"
MIN_JWT_SECRET_LENGTH = 32
DEFAULT_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/rallypos"
DEFAULT_CORS_ORIGIN = "http://localhost:5173"
DEFAULT_JWT_EXPIRE_MINUTES = 60 * 24 * 7

KYUUCON_SSO_DEFAULTS = {
    "issuer": "https://kyuucon-api.jagadsaga.group",
    "discovery_url": "https://kyuucon-api.jagadsaga.group/.well-known/openid-configuration",
    "jwks_url": "https://kyuucon-api.jagadsaga.group/.well-known/jwks.json",
    "authorize_url": "https://kyuucon.jagadsaga.group/oauth/authorize",
    "token_url": "https://kyuucon-api.jagadsaga.group/v1/oauth/token",
    "userinfo_url": "https://kyuucon-api.jagadsaga.group/v1/oauth/userinfo",
    "scopes": "openid profile email",
}


# Phase 17b: digital photo packs. Sizes are decimal (1 MB = 1,000,000 bytes),
# the unit Cloudflare R2 bills in and MAX_STORAGE_BYTES is written in.
BYTES_PER_MB = 1_000_000
DEFAULT_LOCAL_STORAGE_DIR = "./storage/digital_packs"
DEFAULT_MAX_PHOTO_UPLOAD_MB = 50
DEFAULT_BOOTH_QUOTA_MB = 1000
DEFAULT_MAX_PHOTOS_PER_ALBUM = 60
DEFAULT_MAX_STORAGE_BYTES = 9_500_000_000
DEFAULT_SIGNED_URL_TTL_SECONDS = 300


class InsecureConfigError(RuntimeError):
    """Raised at startup when a deployment would run with unsafe settings."""


def _env_str(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


def is_development() -> bool:
    """Read live from the environment; anything but a named dev environment, or no APP_ENV at all, is not."""
    return _env_str("APP_ENV").lower() in _DEV_ENVS


def _env_flag(name: str) -> bool:
    return _env_str(name).lower() in _TRUTHY


def _parse_int_env(name: str, default: int, *, minimum: int | None = None) -> int:
    value = int(_env_str(name, str(default)))
    return max(minimum, value) if minimum is not None else value


def _parse_cors_origins(raw: str, app_env: str) -> list[str]:
    origins = [item.strip().rstrip("/") for item in raw.split(",") if item.strip()]
    if any("*" in origin or origin == "null" for origin in origins):
        raise InsecureConfigError(
            "CORS_ORIGINS must list the exact addresses of the RallyPOS app, e.g. https://pos.example.com. "
            "With * any website could read answers meant for the app."
        )
    if not origins:
        origins = [DEFAULT_CORS_ORIGIN]

    if DEFAULT_CORS_ORIGIN in origins and app_env in _DEV_ENVS:
        for extra in _DEV_EXTRA_ORIGINS:
            if extra not in origins:
                origins.append(extra)
    return origins


def _parse_allowed_hosts(raw: str) -> list[str]:
    return [item.strip().lower() for item in raw.split(",") if item.strip()]


def _check_jwt_secret(secret: str, app_env: str) -> None:
    weak = not secret or secret == DEFAULT_JWT_SECRET or len(secret) < MIN_JWT_SECRET_LENGTH
    if weak and app_env not in _DEV_ENVS:
        raise InsecureConfigError(
            f"JWT_SECRET is missing, the shipped default, or shorter than {MIN_JWT_SECRET_LENGTH} "
            "characters. Anyone could forge session tokens with it. Set a long random value, e.g. "
            "python -c \"import secrets; print(secrets.token_urlsafe(48))\". "
            "(A weak secret is only tolerated with APP_ENV=development.)"
        )


@dataclass(frozen=True)
class KyuuconSsoSettings:
    """Phase 15: "Continue with KYUUCON" (OAuth 2.0 + OIDC, Authorization Code + PKCE).

    `client_secret` is only ever sent server-to-server to the token endpoint
    and is excluded from repr so logs can never leak it.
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
    frontend_url: str
    app_env: str

    @property
    def mock_allowed(self) -> bool:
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
    mode = _env_str("KYUUCON_SSO_MODE", "live").lower()
    if mode not in {"live", "mock"}:
        mode = "live"

    default_frontend = cors_origins[0] if cors_origins else DEFAULT_CORS_ORIGIN
    return KyuuconSsoSettings(
        enabled_flag=_env_flag("KYUUCON_SSO_ENABLED"),
        mode=mode,
        client_id=_env_str("KYUUCON_SSO_CLIENT_ID", "rallypos-mock-client" if mode == "mock" else ""),
        client_secret=_env_str(
            "KYUUCON_SSO_CLIENT_SECRET", "rallypos-mock-secret" if mode == "mock" else ""
        ),
        redirect_uri=_env_str(
            "KYUUCON_SSO_REDIRECT_URI", "http://localhost:8000/api/auth/kyuucon/callback"
        ),
        scopes=_env_str("KYUUCON_SSO_SCOPES") or KYUUCON_SSO_DEFAULTS["scopes"],
        issuer=_env_str("KYUUCON_SSO_ISSUER") or KYUUCON_SSO_DEFAULTS["issuer"],
        discovery_url=_env_str("KYUUCON_SSO_DISCOVERY_URL") or KYUUCON_SSO_DEFAULTS["discovery_url"],
        jwks_url=_env_str("KYUUCON_SSO_JWKS_URL") or KYUUCON_SSO_DEFAULTS["jwks_url"],
        authorize_url=_env_str("KYUUCON_SSO_AUTHORIZE_URL") or KYUUCON_SSO_DEFAULTS["authorize_url"],
        token_url=_env_str("KYUUCON_SSO_TOKEN_URL") or KYUUCON_SSO_DEFAULTS["token_url"],
        userinfo_url=_env_str("KYUUCON_SSO_USERINFO_URL") or KYUUCON_SSO_DEFAULTS["userinfo_url"],
        frontend_url=(_env_str("FRONTEND_URL") or default_frontend).rstrip("/"),
        app_env=app_env,
    )


@dataclass(frozen=True)
class StorageSettings:
    """Phase 17b: where photo packs live and how much of it a booth may use.

    Nothing here is checked at startup: a missing R2 key must never stop the
    POS from selling. app.digital.storage reports it when a photo is touched.
    """

    backend: str  # "local" | "r2"
    local_dir: Path
    r2_account_id: str
    r2_access_key_id: str = field(repr=False)
    r2_secret_access_key: str = field(repr=False)
    r2_bucket_name: str
    max_photo_upload_mb: int
    default_booth_quota_mb: int
    max_photos_per_album: int
    max_storage_bytes: int
    signed_url_ttl_seconds: int

    @property
    def max_photo_bytes(self) -> int:
        return self.max_photo_upload_mb * BYTES_PER_MB


def _load_storage() -> StorageSettings:
    local_dir = Path(_env_str("LOCAL_STORAGE_DIR") or DEFAULT_LOCAL_STORAGE_DIR)
    if not local_dir.is_absolute():
        local_dir = _BACKEND_ROOT / local_dir
    return StorageSettings(
        backend=_env_str("STORAGE_BACKEND").lower() or "local",
        local_dir=local_dir.resolve(),
        r2_account_id=_env_str("R2_ACCOUNT_ID"),
        r2_access_key_id=_env_str("R2_ACCESS_KEY_ID"),
        r2_secret_access_key=_env_str("R2_SECRET_ACCESS_KEY"),
        r2_bucket_name=_env_str("R2_BUCKET_NAME"),
        max_photo_upload_mb=_parse_int_env("MAX_PHOTO_UPLOAD_MB", DEFAULT_MAX_PHOTO_UPLOAD_MB, minimum=1),
        default_booth_quota_mb=_parse_int_env("DEFAULT_BOOTH_QUOTA_MB", DEFAULT_BOOTH_QUOTA_MB, minimum=0),
        max_photos_per_album=_parse_int_env("MAX_PHOTOS_PER_ALBUM", DEFAULT_MAX_PHOTOS_PER_ALBUM, minimum=1),
        max_storage_bytes=_parse_int_env("MAX_STORAGE_BYTES", DEFAULT_MAX_STORAGE_BYTES, minimum=0),
        signed_url_ttl_seconds=_parse_int_env(
            "SIGNED_URL_TTL_SECONDS", DEFAULT_SIGNED_URL_TTL_SECONDS, minimum=30
        ),
    )


@dataclass(frozen=True)
class Settings:
    app_env: str
    database_url: str
    jwt_secret: str = field(repr=False)
    jwt_algorithm: str
    jwt_expire_minutes: int
    cors_origins: list[str]
    # Host names this API answers to; empty means any.
    allowed_hosts: list[str]
    pos_cooldown_seconds: int
    demo_login_enabled: bool
    kyuucon_sso: KyuuconSsoSettings
    storage: StorageSettings

    @property
    def is_production(self) -> bool:
        return self.app_env in _PRODUCTION_ENVS


def load_settings() -> Settings:
    app_env = _env_str("APP_ENV").lower() or "unset"
    jwt_secret = _env_str("JWT_SECRET")
    _check_jwt_secret(jwt_secret, app_env)

    cors_origins = _parse_cors_origins(_env_str("CORS_ORIGINS", DEFAULT_CORS_ORIGIN), app_env)
    return Settings(
        app_env=app_env,
        database_url=_env_str("DATABASE_URL", DEFAULT_DATABASE_URL),
        jwt_secret=jwt_secret or DEFAULT_JWT_SECRET,
        jwt_algorithm="HS256",
        jwt_expire_minutes=_parse_int_env("JWT_EXPIRE_MINUTES", DEFAULT_JWT_EXPIRE_MINUTES),
        cors_origins=cors_origins,
        allowed_hosts=_parse_allowed_hosts(_env_str("ALLOWED_HOSTS")),
        pos_cooldown_seconds=_parse_int_env("POS_COOLDOWN_SECONDS", 10, minimum=0),
        demo_login_enabled=app_env in _DEV_ENVS and _env_flag("ALLOW_DEMO_LOGIN"),
        kyuucon_sso=_load_kyuucon_sso(app_env, cors_origins),
        storage=_load_storage(),
    )


settings = load_settings()