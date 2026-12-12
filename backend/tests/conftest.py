"""Shared pytest setup.

app.config reads the environment once at import time and refuses to start a
non-development deployment with a weak JWT_SECRET. Pin a development APP_ENV
before any test imports the app, so the suite never depends on (or is broken
by) the developer's own backend/.env or shell. Demo sign-in stays off unless a
test turns it on explicitly.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

os.environ["APP_ENV"] = "test"
os.environ.pop("ALLOW_DEMO_LOGIN", None)

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))
