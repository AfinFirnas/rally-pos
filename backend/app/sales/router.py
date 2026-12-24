"""Every route of the Tenant & Sales domain, mounted once by app.main."""

from __future__ import annotations

from fastapi import APIRouter

from .routes import booths, brands, fanmeet, ledger, orders, pos, supporters

router = APIRouter()
router.include_router(ledger.router)
router.include_router(booths.router)
router.include_router(supporters.router)
router.include_router(fanmeet.router)
router.include_router(brands.router)
router.include_router(orders.router)
router.include_router(pos.router)
