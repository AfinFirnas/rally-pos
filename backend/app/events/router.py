"""Every HTTP route of the Event & Organizer domain, mounted by app.main."""

from __future__ import annotations

from fastapi import APIRouter

from .routes import banner, bounties, check_in, directory, floor_traffic, organizer, public, ticketing

router = APIRouter()
# Before directory: its /api/events/{event_id} would otherwise capture "public".
router.include_router(public.router)
router.include_router(directory.router)
router.include_router(check_in.router)
router.include_router(organizer.router)
router.include_router(banner.router)
router.include_router(floor_traffic.router)
router.include_router(bounties.router)
router.include_router(ticketing.events_router)
router.include_router(ticketing.admin_router)
