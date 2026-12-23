from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

from ..meetup_timers import MEETUP_DURATION_MAX_MINUTES, MEETUP_DURATION_MIN_MINUTES
from .common import (
    ApiBaseModel,
    ChatMessageType,
    ChatSenderRole,
    OptionalIsoDatetime,
    StrUUID,
)
from .domain import EventChatMessageOut

MeetupFeedFilter = Literal["all", "active", "ended"]


class LeaderboardEntryOut(ApiBaseModel):
    """Privacy-safe leaderboard entry (never exposes actual_spent_idr)."""

    participant_id: StrUUID
    event_id: StrUUID
    user_id: StrUUID
    username: str
    # What the board ranks by: stamp and capped spend points (sales/scoring.py).
    points: int
    leaderboard_idr: int
    streak_expires_at: OptionalIsoDatetime = None
    stamps_count: int
    rank_position: int
    avatar_url: str | None = None


class LeaderboardResponse(BaseModel):
    event_id: str
    entries: list[LeaderboardEntryOut]


class MeetupsListResponse(BaseModel):
    event_id: str
    messages: list[EventChatMessageOut]
    active_count: int = 0
    ended_count: int = 0


class MeetupDeletedResponse(BaseModel):
    """POST /api/events/{event_id}/meetups/{meetup_id}/close."""

    ok: bool = True
    deleted: bool = True
    message_id: str
    event_id: str


class CreateMeetupRequest(BaseModel):
    message_type: ChatMessageType
    announcement_text: str | None = None
    is_pinned: bool = False
    target_character: str | None = None
    target_location: str | None = None
    target_activity: str | None = None
    sender_role: ChatSenderRole | None = None
    duration_minutes: int | None = Field(
        default=None,
        ge=MEETUP_DURATION_MIN_MINUTES,
        le=MEETUP_DURATION_MAX_MINUTES,
    )

    @model_validator(mode="after")
    def validate_anti_spam_structure(self) -> "CreateMeetupRequest":
        if self.message_type == "admin_announcement":
            if not self.announcement_text or not self.announcement_text.strip():
                raise ValueError("Announcement text is required for admin_announcement.")
            return self

        for field_name in ("target_character", "target_location", "target_activity"):
            value = getattr(self, field_name)
            if not value or not value.strip():
                raise ValueError(f"{field_name} is required for looking_for posts.")
        return self


class MeetupMessageEnvelope(BaseModel):
    message: EventChatMessageOut


class ToggleMeetupInterestResponse(BaseModel):
    message: EventChatMessageOut
    interested: bool