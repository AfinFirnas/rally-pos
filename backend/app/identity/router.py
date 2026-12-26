"""The /api/auth router: every identity endpoint, assembled from routes/."""

from __future__ import annotations

from fastapi import APIRouter

from .routes import cashier, google, kyuucon, kyuucon_mock, password_reset, profile, session, verification

router = APIRouter(prefix="/api/auth", tags=["auth"])
router.include_router(session.router)
router.include_router(cashier.router)
router.include_router(verification.router)
router.include_router(password_reset.router)
router.include_router(profile.router)
router.include_router(google.router)
router.include_router(kyuucon.router)
router.include_router(kyuucon_mock.router)
