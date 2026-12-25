from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

from ..meetup_timers import MEETUP_DURATION_MAX_MINUTES, MEETUP_DURATION_MIN_MINUTES
from .common import (
    ANNOUNCEMENT_MAX_LENGTH,
    MEETUP_TEXT_MAX_LENGTH,
    ApiBaseModel,
    ChatMessageType,
    ChatSenderRole,
    StrUUID,
)
from .domain import EventChatMessageOut

MeetupFeedFilter = Literal["all", "active", "ended"]


class LeaderboardEntryOut(ApiBaseModel):
    """One visitor on the event leaderboard."""

    participant_id: StrUUID
    event_id: StrUUID
    user_id: StrUUID
    username: str
    # Confirmed, non-voided spend at the event: what the board ranks by.
    total_spend_idr: int
    # Breaks ties; the check-in stamp counts too.
    stamps_count: int
    rank_position: int
    # The least extra spend that passes the visitor one rank up; None for #1.
    gap_to_next_rank_idr: int | None = None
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
    announcement_text: str | None = Field(default=None, max_length=ANNOUNCEMENT_MAX_LENGTH)
    is_pinned: bool = False
    target_character: str | None = Field(default=None, max_length=MEETUP_TEXT_MAX_LENGTH)
    target_location: str | None = Field(default=None, max_length=MEETUP_TEXT_MAX_LENGTH)
    target_activity: str | None = Field(default=None, max_length=MEETUP_TEXT_MAX_LENGTH)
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