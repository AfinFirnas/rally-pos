"""Upload, remove and show an event's banner."""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from psycopg import Connection
from starlette.datastructures import UploadFile
from starlette.exceptions import HTTPException as StarletteHTTPException

from ...database import get_db
from ...http_security import BodyLimit
from ...identity.dependencies import require_organizer
from ...schemas import EventEnvelope, EventOut
from ..banner import BANNER_MIME, read_banner, remove_banner, save_banner
from ..banner_image import make_banner
from ..visibility import sanitize_event_for_viewer

router = APIRouter(prefix="/api/events/{event_id}/banner", tags=["events"])

Row = dict[str, Any]

MAX_BANNER_MB = 8
MAX_BANNER_BYTES = MAX_BANNER_MB * 1024 * 1024
TOO_LARGE_MESSAGE = f"Banner images can be up to {MAX_BANNER_MB} MB."
NO_FILE_MESSAGE = "Choose a JPG, PNG or WebP image to upload."
BANNER_NOT_FOUND_MESSAGE = "Banner not found."

UPLOAD_LIMIT = BodyLimit(
    method="POST",
    path=re.compile(r"/api/events/[^/]+/banner"),
    # The form around the file needs a little room too.
    max_bytes=MAX_BANNER_BYTES + 64 * 1024,
    message=TOO_LARGE_MESSAGE,
)
# Every upload gets a new address, so an address never changes its picture.
CACHE_FOREVER = "public, max-age=31536000, immutable"

UPLOAD_FORM = {
    "requestBody": {
        "required": True,
        "content": {
            "multipart/form-data": {
                "schema": {
                    "type": "object",
                    "required": ["file"],
                    "properties": {"file": {"type": "string", "format": "binary"}},
                }
            }
        },
    }
}


async def uploaded_file(request: Request, _: Row = Depends(require_organizer)) -> bytes:
    """The form's `file`. Not a File() parameter: FastAPI would then receive the
    whole upload before it asks who is sending it."""
    try:
        async with request.form(max_files=1, max_fields=8) as form:
            upload = form.get("file")
            if not isinstance(upload, UploadFile):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=NO_FILE_MESSAGE)
            data = await upload.read(MAX_BANNER_BYTES + 1)
    except HTTPException:
        raise
    except StarletteHTTPException as exc:  # not a readable form
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=NO_FILE_MESSAGE) from exc
    if len(data) > MAX_BANNER_BYTES:
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, detail=TOO_LARGE_MESSAGE)
    return data


def _event_out(row: Row, organizer: Row) -> EventEnvelope:
    return EventEnvelope(event=EventOut.model_validate(sanitize_event_for_viewer(row, organizer)))


@router.post("", response_model=EventEnvelope, openapi_extra=UPLOAD_FORM)
def upload_event_banner(
    event_id: str,
    data: bytes = Depends(uploaded_file),
    current_user: Row = Depends(require_organizer),
    conn: Connection[Row] = Depends(get_db),
) -> EventEnvelope:
    return _event_out(save_banner(conn, event_id, make_banner(data)), current_user)


@router.delete("", response_model=EventEnvelope)
def delete_event_banner(
    event_id: str,
    current_user: Row = Depends(require_organizer),
    conn: Connection[Row] = Depends(get_db),
) -> EventEnvelope:
    return _event_out(remove_banner(conn, event_id), current_user)


@router.get("/{file_name}", response_class=Response)
def get_event_banner(event_id: str, file_name: str) -> Response:
    """Public: the landing page shows it to people without a session."""
    banner = read_banner(event_id, file_name)
    if banner is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail=BANNER_NOT_FOUND_MESSAGE)
    return Response(
        banner,
        media_type=BANNER_MIME,
        headers={"Cache-Control": CACHE_FOREVER, "X-Content-Type-Options": "nosniff"},
    )
