from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator, model_validator

from ..identity.display_names import normalize_display_name
from ..identity.emails import normalize_new_email
from ..identity.passwords import NEW_PASSWORD_MAX_LENGTH, validate_password_strength
from ..media import normalize_image_url
from .common import DemoPresetRole, IsoDatetime, ViewMode
from .domain import UserOut


# Not \d: that also matches digits of other scripts.
CASHIER_PIN_PATTERN = r"^[0-9]{4}$"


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


class VerificationRequiredResponse(BaseModel):
    """The account waits for the code sent to `email`: there is no session yet."""

    verification_required: Literal[True] = True
    email: str
    # Names this sign-up; it signs nobody in. Send it with the code.
    verification_token: str
    # False: the email could not be sent, or a limit is used up. Ask for a new code.
    code_sent: bool
    expires_in_seconds: int
    resend_available_in_seconds: int


class VerifyEmailOtpRequest(BaseModel):
    """POST /api/auth/verify-email-otp."""

    model_config = ConfigDict(extra="forbid")

    email: str = Field(min_length=3, max_length=320)
    otp: str = Field(pattern=r"^[0-9]{6}$")
    verification_token: str | None = Field(default=None, max_length=2048)

    @field_validator("email")
    @classmethod
    def _clean_email(cls, v: str) -> str:
        return v.strip().lower()


class ResendEmailOtpRequest(BaseModel):
    """POST /api/auth/resend-email-otp. `new_email` corrects a mistyped address."""

    model_config = ConfigDict(extra="forbid")

    email: str = Field(min_length=3, max_length=320)
    verification_token: str | None = Field(default=None, max_length=2048)
    new_email: str | None = Field(default=None, min_length=3, max_length=320)

    @field_validator("email")
    @classmethod
    def _clean_email(cls, v: str) -> str:
        return v.strip().lower()

    @field_validator("new_email")
    @classmethod
    def _clean_new_email(cls, v: str | None) -> str | None:
        return None if v is None else normalize_new_email(v)

    @model_validator(mode="after")
    def _token_for_a_change(self) -> "ResendEmailOtpRequest":
        if self.new_email is not None and self.verification_token is None:
            raise ValueError("Changing the address needs the verification_token of the sign-up.")
        return self


class ResendEmailOtpResponse(BaseModel):
    """The same answer whether or not an account waits for this address."""

    ok: Literal[True] = True
    email: str
    expires_in_seconds: int
    resend_available_in_seconds: int


class ForgotPasswordRequest(BaseModel):
    """POST /api/auth/forgot-password."""

    model_config = ConfigDict(extra="forbid")

    email: str = Field(min_length=3, max_length=320)

    @field_validator("email")
    @classmethod
    def _clean_email(cls, v: str) -> str:
        return v.strip().lower()


class ForgotPasswordResponse(BaseModel):
    """The same answer whether or not the email has an account."""

    ok: Literal[True] = True
    message: str
    expires_in_seconds: int
    resend_available_in_seconds: int


class ResetPasswordRequest(BaseModel):
    """POST /api/auth/reset-password."""

    model_config = ConfigDict(extra="forbid")

    email: str = Field(min_length=3, max_length=320)
    code: str = Field(pattern=r"^[0-9]{6}$")
    new_password: str = Field(min_length=1, max_length=1024)

    @field_validator("email")
    @classmethod
    def _clean_email(cls, v: str) -> str:
        return v.strip().lower()

    @field_validator("new_password")
    @classmethod
    def _strong_password(cls, v: str) -> str:
        validate_password_strength(v)
        return v


class ResetPasswordResponse(BaseModel):
    ok: Literal[True] = True
    message: str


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
    # Only used when KYUUCON did not verify an address: it gets a code first.
    email: str | None = Field(default=None, min_length=3, max_length=320)

    @field_validator("email")
    @classmethod
    def _clean_email(cls, v: str | None) -> str | None:
        return None if v is None else normalize_new_email(v)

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


class CashierSessionOut(BaseModel):
    """The booth a device in Cashier Mode is locked to."""

    event_id: str
    event_name: str
    brand_id: str
    brand_name: str
    booth_id: str
    booth_number: str
    locked_at: IsoDatetime


class CashierLockRequest(BaseModel):
    """POST /api/auth/cashier-lock."""

    model_config = ConfigDict(extra="forbid")

    event_id: UUID
    pin: str = Field(pattern=CASHIER_PIN_PATTERN)


class CashierLockResponse(AuthResponse):
    """The new session of this device. The one it had is signed out."""

    cashier: CashierSessionOut


class CashierUnlockRequest(BaseModel):
    """POST /api/auth/cashier-unlock: the PIN or the account password."""

    model_config = ConfigDict(extra="forbid")

    pin: str | None = Field(default=None, pattern=CASHIER_PIN_PATTERN)
    password: str | None = Field(default=None, min_length=1, max_length=1024)

    @model_validator(mode="after")
    def _exactly_one(self) -> "CashierUnlockRequest":
        if (self.pin is None) == (self.password is None):
            raise ValueError("Send either pin or password.")
        return self


class UserEnvelope(BaseModel):
    user: UserOut | None
    # Set while this device is in Cashier Mode.
    cashier: CashierSessionOut | None = None


class OkResponse(BaseModel):
    ok: bool = True