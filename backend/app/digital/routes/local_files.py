"""STORAGE_BACKEND=local only: the endpoints behind the local signed URLs.

They behave like R2's presigned URLs: no session token, the signature in the
query string is the permission. A changed, reused-for-another-file or expired
link is 403, and so is an upload link whose photo is finished or deleted.
With STORAGE_BACKEND=r2 these routes answer 404.
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

from ..storage import LOCAL_STORAGE_PATH, LocalStorageProvider, ObjectExists, content_disposition, local_storage
from ..uploads import is_awaiting_upload

router = APIRouter(prefix=LOCAL_STORAGE_PATH, tags=["local storage"])

LINK_REJECTED_MESSAGE = "This file link is invalid or has expired."
FILE_NOT_FOUND_MESSAGE = "File not found."
UPLOAD_MISMATCH_MESSAGE = "The file does not match this upload link."
ALREADY_UPLOADED_MESSAGE = "This file was already uploaded."


def _forbidden(detail: str = LINK_REJECTED_MESSAGE) -> HTTPException:
    return HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)


def _file_not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=FILE_NOT_FOUND_MESSAGE)


def _verified(request: Request, method: str, key: str) -> tuple[LocalStorageProvider, dict[str, str]]:
    storage = local_storage()
    if storage is None:
        raise _file_not_found()
    params = dict(request.query_params)
    if not storage.verify(method, key, params):
        raise _forbidden()
    return storage, params


@router.put("/{key:path}")
async def put_local_file(key: str, request: Request) -> Response:
    storage, params = _verified(request, "PUT", key)
    size_bytes = int(params["size"])
    if (
        request.headers.get("content-type") != params["type"]
        or request.headers.get("content-length") != params["size"]
    ):
        raise _forbidden(UPLOAD_MISMATCH_MESSAGE)
    if not await run_in_threadpool(is_awaiting_upload, key):
        raise _forbidden()
    try:
        saved = await storage.save(key, request.stream(), size_bytes=size_bytes)
    except ObjectExists as exc:
        raise HTTPException(status.HTTP_412_PRECONDITION_FAILED, detail=ALREADY_UPLOADED_MESSAGE) from exc
    if not saved:
        raise _forbidden(UPLOAD_MISMATCH_MESSAGE)
    if not await run_in_threadpool(is_awaiting_upload, key):
        # Deleted while the file was still arriving: leave nothing behind.
        await run_in_threadpool(storage.delete, [key])
        raise _forbidden()
    return Response(status_code=status.HTTP_200_OK)


@router.get("/{key:path}")
def get_local_file(key: str, request: Request) -> FileResponse:
    storage, params = _verified(request, "GET", key)
    path = storage.path_for(key)
    if not path.is_file():
        raise _file_not_found()
    return FileResponse(
        path,
        media_type=params["type"],
        headers={
            "Content-Disposition": content_disposition(params.get("download")),
            "Cache-Control": f"private, max-age={storage.ttl_seconds}",
            "X-Content-Type-Options": "nosniff",
        },
    )
