"""Encrypts the Void PINs that are still plain text in the database.

Needed once, for events from before PINs were encrypted. Uses backend/.env, the
same as the API: its DATABASE_URL and TICKETING_MASTER_KEY. From backend/:

    python scripts/encrypt_void_pins.py            only shows what it would do
    python scripts/encrypt_void_pins.py --apply    encrypts them

Restart the API with the new version first: an older one can't read encrypted
PINs. The PINs themselves stay the same and are never printed. All of them are
saved or none, and running it again changes nothing.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Any

import psycopg
from psycopg.rows import dict_row

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import settings  # noqa: E402
from app.events.void_pin_storage import (  # noqa: E402
    VoidPinUnreadable,
    decrypt_void_pin,
    encrypt_void_pin,
    is_encrypted,
)
from app.services.ticketing.crypto import (  # noqa: E402
    MASTER_KEY_ENV,
    SecretStoreUnavailable,
    derive_fernet,
    master_keys,
)

OLD_DEFAULT_PIN = "123456"


class Stop(Exception):
    """A reason to change nothing."""


def check_key() -> None:
    """The development key the API falls back to is public, so it is not good enough here."""
    if not master_keys():
        raise Stop(f"{MASTER_KEY_ENV} is not set. Use the same value as the API.")
    try:
        for key in master_keys():
            derive_fernet(key, b"check")
    except SecretStoreUnavailable as exc:
        raise Stop(str(exc)) from exc


def encrypt_plain_pins(conn: psycopg.Connection[dict[str, Any]], *, apply: bool) -> int:
    """Returns how many PINs are (or would be) encrypted. Runs in the caller's transaction."""
    lock = " FOR UPDATE" if apply else ""
    events = conn.execute(f"SELECT id, name, admin_void_pin FROM public.events ORDER BY created_at, id{lock}").fetchall()

    plain, unreadable, on_default = {}, [], []
    for event in events:
        stored = event["admin_void_pin"]
        if not is_encrypted(stored):
            plain[event["id"]] = stored
        try:
            if decrypt_void_pin(stored) == OLD_DEFAULT_PIN:
                on_default.append(event["name"])
        except VoidPinUnreadable:
            unreadable.append(event["name"])

    print(f"Events: {len(events)}. Plain-text PINs: {len(plain)}. Already encrypted: {len(events) - len(plain)}.")
    for name in on_default:
        print(f"  Still uses the old default PIN, set a new one in Edit Event: {name}")
    if unreadable:
        raise Stop(
            f"These PINs were encrypted with another {MASTER_KEY_ENV}: {', '.join(unreadable)}. "
            "Use the key they were saved with, or set a new PIN for them in Edit Event."
        )
    if not apply or not plain:
        return len(plain)

    for event_id, pin in plain.items():
        conn.execute(
            "UPDATE public.events SET admin_void_pin = %s WHERE id = %s", (encrypt_void_pin(pin), event_id)
        )
    saved = conn.execute("SELECT id, admin_void_pin FROM public.events WHERE id = ANY(%s)", (list(plain),)).fetchall()
    readable = {row["id"]: decrypt_void_pin(row["admin_void_pin"]) for row in saved if is_encrypted(row["admin_void_pin"])}
    if readable != plain:
        raise Stop("An encrypted PIN did not read back the same.")
    return len(plain)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Encrypt the Void PINs that are still plain text.")
    parser.add_argument("--apply", action="store_true", help="save the encrypted PINs; without it nothing changes")
    apply = parser.parse_args(argv).apply
    try:
        check_key()
        with psycopg.connect(settings.database_url, row_factory=dict_row, connect_timeout=10) as conn:
            print(f"Database: {conn.info.dbname} on {conn.info.host}:{conn.info.port}")
            conn.execute("SET LOCAL lock_timeout = '10s'")
            count = encrypt_plain_pins(conn, apply=apply)
    except (Stop, psycopg.Error) as exc:
        print(f"Stopped, nothing was changed: {exc}", file=sys.stderr)
        return 1
    if not count:
        print("Nothing to do.")
    elif apply:
        print(f"Done: {count} encrypted.")
    else:
        print(f"Nothing was changed. Run it again with --apply to encrypt {count}.")
    return 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")  # event names a Windows console can't show
    raise SystemExit(main())
