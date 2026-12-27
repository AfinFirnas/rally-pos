"""Turns an uploaded picture into an event banner.

Nothing of the original file is stored: the picture is decoded, turned upright,
made smaller where needed and written anew as WebP. That leaves out the camera's
EXIF data (time, place, serial number) and whatever else the file carried.
"""

from __future__ import annotations

from io import BytesIO

from fastapi import HTTPException, status
from PIL import Image, ImageCms, ImageOps

MAX_WIDTH, MAX_HEIGHT = 1600, 1200
WEBP_QUALITY = 84
# A few kilobytes can unpack to gigabytes. Phone cameras go up to 50 megapixels.
MAX_PIXELS = 51_000_000

NOT_AN_IMAGE_MESSAGE = "This file could not be opened as a JPG, PNG or WebP image."
TOO_MANY_PIXELS_MESSAGE = "This image has too many pixels. Use one up to 50 megapixels."


def _refused(message: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=message)


def make_banner(data: bytes) -> bytes:
    """The WebP to store. 400 for anything that is not a complete JPG, PNG or WebP."""
    try:
        # The content decides, never the file name or the browser's label. Reads the header only.
        image = Image.open(BytesIO(data), formats=("JPEG", "PNG", "WEBP"))
        too_big = image.width * image.height > MAX_PIXELS
    except Image.DecompressionBombError:
        too_big = True
    except Exception as exc:  # Pillow has no common error for broken files
        raise _refused(NOT_AN_IMAGE_MESSAGE) from exc
    if too_big:
        raise _refused(TOO_MANY_PIXELS_MESSAGE)
    try:
        return _convert(image)
    except Exception as exc:
        raise _refused(NOT_AN_IMAGE_MESSAGE) from exc


def _convert(image: Image.Image) -> bytes:
    ImageOps.exif_transpose(image, in_place=True)
    mode = "RGBA" if image.has_transparency_data else "RGB"
    if image.mode not in ("RGB", "RGBA", "CMYK"):
        image = image.convert(mode)
    image.thumbnail((MAX_WIDTH, MAX_HEIGHT), Image.Resampling.LANCZOS)
    image = _to_srgb(image, mode)
    banner = BytesIO()
    image.save(banner, "WEBP", quality=WEBP_QUALITY)
    return banner.getvalue()


def _to_srgb(image: Image.Image, mode: str) -> Image.Image:
    """Phones save wide-gamut colors, which look dull once the color profile is gone."""
    profile = image.info.get("icc_profile")
    if profile:
        try:
            return ImageCms.profileToProfile(
                image, BytesIO(profile), ImageCms.createProfile("sRGB"), outputMode=mode
            )
        except (ImageCms.PyCMSError, OSError):
            pass  # a broken profile: use the plain colors
    return image if image.mode == mode else image.convert(mode)
