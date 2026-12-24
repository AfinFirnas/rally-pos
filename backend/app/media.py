"""Phase 6 media rules: profile avatars and catalog item thumbnails.

Images use the same storage pattern as the booth stamp artwork: the browser
center-crops the upload to a 1:1 256x256 WebP/JPEG and sends it as a data URL
(or the client may reference a site-relative path). This module only validates
what gets stored; it never decodes or re-encodes images.

Links to other sites are refused: everybody who sees the picture would load it
from there, which tells that site who is at the event and from which address.
"""

from __future__ import annotations

import re

# A 256x256 WebP/JPEG is ~10-60 KB; base64 adds a third. The client targets
# well below this, so the cap only stops oversized or hand-crafted payloads.
MAX_IMAGE_URL_LENGTH = 400_000

# SVG is deliberately excluded: user uploads are raster photos only.
_DATA_IMAGE_URL = re.compile(r"^data:image/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$")
# The built-in stamp designs. Only ever shown through <img>, where SVG cannot run scripts.
_DATA_SVG_URL = re.compile(r"^data:image/svg\+xml[;,][^\s\"'<>]+$")
# Site-relative path such as /uploads/avatars/u1.webp, but not //host or /\\host (another site).
_SITE_PATH = re.compile(r"^/(?![/\\])[^\s\"'<>\\]*$")

MIGRATION_004_MISSING = (
    "Photos and live meetup timers are not available yet: "
    "apply sql/migrations/004_phase6_media_and_meetups.sql."
)


def normalize_image_url(raw: str | None, *, allow_svg: bool = False) -> str | None:
    """Trim and validate an avatar / item / stamp image reference.

    None or a blank string means "no image" (returns None, which clears the
    stored value). Raises ValueError with a user-facing message otherwise.
    """
    if raw is None:
        return None
    value = raw.strip()
    if not value:
        return None
    if len(value) > MAX_IMAGE_URL_LENGTH:
        raise ValueError(
            f"Image is too large ({len(value) // 1000} KB). Upload a smaller photo; "
            "it is cropped to 256x256 automatically."
        )
    if _DATA_IMAGE_URL.match(value) or _SITE_PATH.match(value) or (allow_svg and _DATA_SVG_URL.match(value)):
        return value
    raise ValueError("Image must be a PNG, JPEG or WebP upload. Links to other sites are not supported.")
