from __future__ import annotations

import os
from dataclasses import dataclass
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

    return Settings(
        app_env=app_env,
        database_url=database_url,
        jwt_secret=jwt_secret,
        jwt_algorithm="HS256",
        jwt_expire_minutes=expire_minutes,
        cors_origins=_parse_cors_origins(cors_raw),
        pos_cooldown_seconds=max(0, cooldown),
        demo_login_enabled=app_env in _DEV_ENVS and _env_flag("ALLOW_DEMO_LOGIN"),
    )


settings = load_settings()
