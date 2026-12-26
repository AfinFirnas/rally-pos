"""An HTTP error the app reacts to by code, not by its text."""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException


class ApiError(HTTPException):
    """Answers {error, message, detail, code, **extra} (see app.main)."""

    def __init__(
        self, status_code: int, code: str, message: str, *, headers: dict[str, str] | None = None, **extra: Any
    ) -> None:
        super().__init__(status_code=status_code, detail=message, headers=headers)
        self.code = code
        self.extra = extra
