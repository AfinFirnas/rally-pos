"""Safe dot-path JSON extraction for the Custom REST adapter.

`data.holder.name` or `items.0.id`: plain keys and list indexes only. No
eval, no expressions, no attribute access; a missing step yields None.
"""

from __future__ import annotations

import re
from typing import Any

MAX_DEPTH = 12
_SEGMENT_RE = re.compile(r"^[A-Za-z0-9_\-$@]{1,64}$")


def validate_dot_path(path: str) -> str:
    clean = (path or "").strip()
    if not clean:
        raise ValueError("Response mapping paths must not be empty.")
    segments = clean.split(".")
    if len(segments) > MAX_DEPTH:
        raise ValueError(f"Response mapping path '{clean}' is deeper than {MAX_DEPTH} levels.")
    for segment in segments:
        if not _SEGMENT_RE.fullmatch(segment):
            raise ValueError(f"Response mapping path '{clean}' has an invalid segment '{segment}'.")
    return clean


def extract(document: Any, path: str | None) -> Any:
    if not path:
        return None
    current = document
    for segment in path.split(".")[:MAX_DEPTH]:
        if isinstance(current, dict):
            if segment not in current:
                return None
            current = current[segment]
        elif isinstance(current, list) and segment.isdigit():
            index = int(segment)
            if index >= len(current):
                return None
            current = current[index]
        else:
            return None
    return current
