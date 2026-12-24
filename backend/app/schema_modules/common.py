from __future__ import annotations

from datetime import date, datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, BeforeValidator, ConfigDict

ViewMode = Literal["buyer", "merchant"]
EventStatus = Literal["draft", "active", "archived"]
CheckInMode = Literal["open", "ticket_required"]
TicketRoleType = Literal["buyer", "merchant"]
UserTypeCode = str
StampType = Literal["checkin", "booth"]
TransactionStatus = Literal["completed", "voided"]
ChatSenderRole = Literal["organizer", "buyer", "merchant"]
ChatMessageType = Literal["admin_announcement", "looking_for"]
SupporterBoardVisibility = Literal["private", "top3", "top10", "top20"]
SupporterScope = Literal["event", "all_time"]
ItemType = Literal["physical", "digital", "bundle"]
PhotoMimeType = Literal["image/jpeg", "image/png", "image/webp"]
DemoPresetRole = Literal["fresh_buyer", "active_buyer", "merchant", "admin"]

DEFAULT_MEETUP_LOCATIONS: tuple[str, ...] = (
    "Main Stage",
    "Photo Zone A",
    "Cosplay Lounge",
    "Food Court",
)
SOCIAL_HANDLE_MAX_LENGTH = 120
EVENT_TIME_MAX_LENGTH = 60
VENUE_LOCATION_MAX_LENGTH = 160
MAX_STOCK_QTY = 1_000_000
MAX_SORT_ORDER = 1_000_000
# One item. A cart of 100 lines of 999 pieces still fits BIGINT.
MAX_PRICE_IDR = 999_999_999
MAX_SALE_IDR = 99_999_999_999
BRAND_DESCRIPTION_MAX_LENGTH = 500
EVENT_DESCRIPTION_MAX_LENGTH = 5_000
TICKET_CODE_MAX_LENGTH = 64
MAX_TICKETS_PER_IMPORT = 5_000
MAX_VENUE_NAMES = 100
VENUE_NAME_MAX_LENGTH = 80
ANNOUNCEMENT_MAX_LENGTH = 2_000
MEETUP_TEXT_MAX_LENGTH = 200
# Scoring settings (PostgreSQL INTEGER columns, well below its limit).
MAX_STAMP_BONUS_POINTS = 1_000_000
MAX_SCORING_IDR = 1_000_000_000
PERK_NOTE_MAX_LENGTH = 140


def _to_iso(value: Any) -> Any:
    if isinstance(value, datetime):
        return value.isoformat().replace("+00:00", "Z")
    return value


def _to_str(value: Any) -> Any:
    if isinstance(value, UUID):
        return str(value)
    return value


def _to_required_str(value: Any) -> Any:
    return str(value) if value is not None else value


def _to_plain_date(value: Any) -> Any:
    return value.isoformat() if isinstance(value, date) else value


def _to_float(value: Any) -> Any:
    return float(value) if value is not None else value


def _to_uuid_list(value: Any) -> list[str]:
    return [str(item) for item in (value or [])]


StrUUID = Annotated[str, BeforeValidator(_to_required_str)]
OptionalStrUUID = Annotated[str | None, BeforeValidator(_to_str)]
UuidStrList = Annotated[list[str], BeforeValidator(_to_uuid_list)]
IsoDatetime = Annotated[str, BeforeValidator(_to_iso)]
OptionalIsoDatetime = Annotated[str | None, BeforeValidator(_to_iso)]
OptionalPlainDate = Annotated[str | None, BeforeValidator(_to_plain_date)]
CoercedFloat = Annotated[float, BeforeValidator(_to_float)]
OptionalCoercedFloat = Annotated[float | None, BeforeValidator(_to_float)]


class ApiBaseModel(BaseModel):
    model_config = ConfigDict(from_attributes=True, populate_by_name=True)


def normalize_meetup_locations(values: list[str]) -> list[str]:
    """Trim, reject blanks, de-duplicate (case-insensitive, first wins), require at least one."""
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in values:
        location = raw.strip()
        if not location:
            raise ValueError("Meetup locations cannot be empty.")
        if len(location) > VENUE_NAME_MAX_LENGTH:
            raise ValueError(f"Meetup locations must be at most {VENUE_NAME_MAX_LENGTH} characters.")
        key = location.casefold()
        if key not in seen:
            seen.add(key)
            cleaned.append(location)
    if not cleaned:
        raise ValueError("At least one meetup location is required.")
    if len(cleaned) > MAX_VENUE_NAMES:
        raise ValueError(f"An event can have at most {MAX_VENUE_NAMES} meetup locations.")
    return cleaned


def normalize_social_handle(raw: str | None) -> str | None:
    """Trim a social / portfolio handle; blank means unset."""
    value = " ".join((raw or "").split())
    if not value:
        return None
    if len(value) > SOCIAL_HANDLE_MAX_LENGTH:
        raise ValueError(
            f"Social / portfolio handle must be at most {SOCIAL_HANDLE_MAX_LENGTH} characters."
        )
    return value


def clean_optional_text(value: str | None, max_length: int, label: str) -> str | None:
    text = " ".join((value or "").split())
    if not text:
        return None
    if len(text) > max_length:
        raise ValueError(f"{label} must be at most {max_length} characters.")
    return text


def check_event_date_range(start: date | None, end: date | None) -> None:
    if end is not None and start is None:
        raise ValueError("Add a start date before the end date.")
    if start is not None and end is not None and end < start:
        raise ValueError("End date cannot be before the start date.")