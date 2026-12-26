"""Every route of the photo pack domain, mounted once by app.main."""

from __future__ import annotations

from fastapi import APIRouter

from .routes import albums, collection, local_files, organizer_storage

router = APIRouter()
router.include_router(albums.router, prefix="/api/booths/{booth_id}/albums")
router.include_router(albums.router, prefix="/api/tenants/{tenant_id}/albums")
router.include_router(collection.router)
router.include_router(organizer_storage.router)
router.include_router(local_files.router)
