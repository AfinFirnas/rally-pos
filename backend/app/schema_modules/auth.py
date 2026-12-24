from __future__ import annotations

from typing import Literal

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator, model_validator

from ..identity.display_names import normalize_display_name
from ..identity.emails import normalize_new_email
from ..identity.passwords import NEW_PASSWORD_MAX_LENGTH, validate_password_strength
from ..media import normalize_image_url
from .common import DemoPresetRole, ViewMode
from .domain import UserOut


class LoginRequest(BaseModel):
    # Existing accounts keep signing in: the rules for new ones do not apply here.
    email: str = Field(min_length=3, max_length=320)
    password: str = Field(min_length=1, max_length=1024)


class RegisterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: str = Field(min_length=3, max_length=320)
    username: str = Field(min_length=1, max_length=200)
    password: str = Field(min_length=1, max_length=1024)

    @field_validator("email")
    @classmethod
    def _clean_email(cls, v: str) -> str:
        return normalize_new_email(v)

    @field_validator("password")
    @classmethod
    def _strong_password(cls, v: str) -> str:
        validate_password_strength(v)
        return v

    @field_validator("username")
    @classmethod
    def _clean_username(cls, v: str) -> str:
        return normalize_display_name(v)


class DisplayNameAvailabilityResponse(BaseModel):
    """GET /api/auth/display-name-available. Never reveals who holds the name."""

    available: bool
    reason: str | None = None


class KyuuconSsoConfigResponse(BaseModel):
    """GET /api/auth/kyuucon/config."""

    enabled: bool
    mode: Literal["live", "mock"]


_BROWSER_SECRET = Field(min_length=32, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")


class KyuuconStartRequest(BaseModel):
    """POST /api/auth/kyuucon/start.

    `browser_secret` is a random value this browser keeps. The sign-in can only
    be finished by sending it again, so a link from somebody else's sign-in is
    useless.
    """

    model_config = ConfigDict(extra="forbid")

    browser_secret: str = _BROWSER_SECRET
    redirect: str | None = Field(default=None, max_length=512)


class KyuuconStartResponse(BaseModel):
    authorize_url: str


class KyuuconCompleteRequest(BaseModel):
    """POST /api/auth/kyuucon/complete: 1-step username onboarding."""

    model_config = ConfigDict(extra="forbid")

    onboarding_token: str = Field(min_length=20, max_length=4096)
    browser_secret: str = _BROWSER_SECRET
    display_name: str = Field(min_length=1, max_length=200)

    @field_validator("display_name")
    @classmethod
    def _clean_display_name(cls, v: str) -> str:
        return normalize_display_name(v)


class KyuuconSessionRequest(BaseModel):
    """POST /api/auth/kyuucon/session: redeem the single-use login ticket."""

    model_config = ConfigDict(extra="forbid")

    login_ticket: str = Field(min_length=20, max_length=4096)
    browser_secret: str = _BROWSER_SECRET


class DemoAuthRequest(BaseModel):
    preset: DemoPresetRole = "fresh_buyer"


class SwitchViewModeRequest(BaseModel):
    active_view_mode: ViewMode


class UpdateProfileRequest(BaseModel):
    """PATCH /api/auth/me. Omitted fields stay unchanged."""

    username: str | None = Field(
        default=None, validation_alias=AliasChoices("username", "display_name")
    )
    anonymous_leaderboard: bool | None = None
    avatar_url: str | None = None

    @field_validator("username")
    @classmethod
    def _clean_username(cls, v: str | None) -> str | None:
        return None if v is None else normalize_display_name(v)

    @field_validator("avatar_url")
    @classmethod
    def _clean_avatar(cls, v: str | None) -> str | None:
        return normalize_image_url(v)

    @property
    def avatar_sent(self) -> bool:
        return "avatar_url" in self.model_fields_set

    @model_validator(mode="after")
    def _require_a_change(self) -> "UpdateProfileRequest":
        if self.username is None and self.anonymous_leaderboard is None and not self.avatar_sent:
            raise ValueError(
                "Nothing to update: send username, anonymous_leaderboard and/or avatar_url."
            )
        return self


class ChangePasswordRequest(BaseModel):
    """POST /api/auth/change-password."""

    current_password: str = Field(min_length=1, max_length=1024)
    new_password: str = Field(min_length=1, max_length=NEW_PASSWORD_MAX_LENGTH)


class ChangePasswordResponse(BaseModel):
    ok: bool = True
    token: str
    other_sessions_signed_out: bool = True


class AuthResponse(BaseModel):
    token: str
    user: UserOut


class UserEnvelope(BaseModel):
    user: UserOut | None


class OkResponse(BaseModel):
    ok: bool = True