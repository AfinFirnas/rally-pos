"""Google sign-in is switched off (Phase 21).

It would sign people in without the emailed code. While ENABLE_GOOGLE_SSO is
off these addresses refuse every request. RallyPOS has no Google sign-in of its
own yet, so switching the flag on only says that.
"""

from __future__ import annotations

from fastapi import APIRouter, status

from ...api_error import ApiError
from ...config import settings

router = APIRouter(prefix="/google")

GOOGLE_SSO_DISABLED_MESSAGE = "Google sign-in is not available. Use your email and password."


@router.get("", include_in_schema=False)
@router.get("/start", include_in_schema=False)
@router.post("/start", include_in_schema=False)
@router.get("/callback", include_in_schema=False)
def google_sso() -> None:
    if not settings.google_sso_enabled:
        raise ApiError(status.HTTP_404_NOT_FOUND, "GOOGLE_SSO_DISABLED", GOOGLE_SSO_DISABLED_MESSAGE)
    raise ApiError(
        status.HTTP_501_NOT_IMPLEMENTED, "GOOGLE_SSO_NOT_IMPLEMENTED", "Google sign-in is not set up on this server."
    )
