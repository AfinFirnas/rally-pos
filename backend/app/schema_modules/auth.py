from __future__ import annotations

from typing import Literal

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator, model_validator

from ..identity.display_names import normalize_display_name
from ..identity.passwords import NEW_PASSWORD_MAX_LENGTH
from ..media import normalize_image_url
from .common import DemoPresetRole, ViewMode
from .domain import UserOut


class LoginRequest(BaseModel):
    email: str = Field(min_length=3)
    password: str = Field(min_length=1)


class RegisterRequest(BaseModel):
    email: str = Field(min_length=3)
    username: str = Field(min_length=1, max_length=200)
    password: str = Field(min_length=4)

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


class KyuuconCompleteRequest(BaseModel):
    """POST /api/auth/kyuucon/complete: 1-step username onboarding."""

    model_config = ConfigDict(extra="forbid")

    onboarding_token: str = Field(min_length=20, max_length=4096)
    display_name: str = Field(min_length=1, max_length=200)

    @field_validator("display_name")
    @classmethod
    def _clean_display_name(cls, v: str) -> str:
        return normalize_display_name(v)


class KyuuconSessionRequest(BaseModel):
    """POST /api/auth/kyuucon/session: redeem the single-use login ticket."""

    model_config = ConfigDict(extra="forbid")

    login_ticket: str = Field(min_length=20, max_length=4096)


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