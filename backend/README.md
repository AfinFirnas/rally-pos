# RallyPOS Standalone Backend (FastAPI + PostgreSQL)

Standalone REST API server for **RallyPOS**, implementing 1:1 contract parity with `API_CONTRACT.md` and `src/services/apiClient.ts`.

## Prerequisites (Windows)

- **Python 3.11+** (`py --version`)
- **PostgreSQL 16+** with `psql` and `createdb` available in `PATH` (typically `C:\Program Files\PostgreSQL\16\bin`)

---

## Windows PowerShell Setup Guide

### 1. Create and Activate Virtual Environment

```powershell
cd backend
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
```

> If PowerShell blocks script execution, allow it for the current session:
> ```powershell
> Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
> .\.venv\Scripts\Activate.ps1
> ```

### 2. Install Dependencies

```powershell
python -m pip install --upgrade pip
pip install -r requirements.txt
```

### 3. Configure Environment Variables

```powershell
Copy-Item .env.example .env
```

Edit `.env` if your PostgreSQL credentials, port, or frontend origin differ:

```env
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/rallypos
JWT_SECRET=change-me-in-production
CORS_ORIGINS=http://localhost:5173
APP_ENV=development
ALLOW_DEMO_LOGIN=1
```

> **Security:** the server refuses to start with a missing, short (< 32 chars) or default `JWT_SECRET` unless `APP_ENV=development`. Demo sign-in (`POST /api/auth/demo`, including the seeded organizer) and the seeded `DEMO_HASH_*` accounts only work with `APP_ENV=development` **and** `ALLOW_DEMO_LOGIN=1`. In production set `APP_ENV=production`, a random `JWT_SECRET` (`python -c "import secrets; print(secrets.token_urlsafe(48))"`) and leave `ALLOW_DEMO_LOGIN` unset.

> **Note:** When `http://localhost:5173` is configured in `CORS_ORIGINS`, the server also permits `http://localhost:3000`, `http://127.0.0.1:5173`, and `http://127.0.0.1:3000` for local Vite development flexibility.

### 4. Create PostgreSQL Database & Apply Schema + Seed Data

Make sure the PostgreSQL service is running, then create the `rallypos` database and load `sql\schema.sql` and `sql\seed.sql`:

```powershell
createdb -U postgres rallypos
psql -U postgres -d rallypos -f sql\schema.sql
psql -U postgres -d rallypos -f sql\seed.sql
```

*(Alternatively, using `psql` alone to create the database:)*

```powershell
psql -U postgres -c "CREATE DATABASE rallypos;"
psql -U postgres -d rallypos -f sql\schema.sql
psql -U postgres -d rallypos -f sql\seed.sql
```

`sql\seed.sql` is idempotent (`ON CONFLICT DO NOTHING`) and provisions the Comifuro Demo and Creators Super Fest 2024 datasets, including:
- 9 global merchant brands (`tenants`) with reusable menus (`tenant_items`) and 10 event booths (`tenant_events`)
- 15 attendees (`EV-` passes, stamps, dual-IDR balances)
- Claimable demo ticket codes `TKT-DEMO-BYR` and `TKT-DEMO-SLR`
- Initial itemized transactions (`transaction_items`) and meetup messages

`sql\seed.sql` is generated from `frontend\src\db\seed.ts` so Demo Mode and the database start from identical data.

#### Upgrading an existing database (Phase 1 data model)

`sql\schema.sql` is for **fresh** databases only. A database created before the Phase 1 refactor (per-event `tenants` rows, `transactions.item_summary`) must be upgraded once with the migration instead. Back it up first:

```powershell
pg_dump -U postgres -d rallypos -F c -f rallypos_before_001.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\001_phase1_tenant_events_and_tx_items.sql
```

The migration runs in a single transaction, verifies row counts and sales totals before dropping legacy columns, and refuses to run twice.

#### Upgrading to the Phase 2 role model (migration 002)

Phase 2 replaces `users.is_merchant` / `users.is_admin` with `user_types` + `user_role_assignments` and turns `ticket_uids.role_type` into a foreign key to `user_types.code`. Apply it after 001, with the API server stopped, and back up first:

```powershell
pg_dump -U postgres -d rallypos -F c -f rallypos_before_002.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\002_phase2_user_types_and_roles.sql
```

It runs in one transaction, grants every user `buyer` (plus `merchant` / `organizer` from the old flags), maps legacy ticket roles (`seller` -> `merchant`, `attendee` -> `buyer`, `admin` -> `organizer`, ...), aborts on any ticket role it cannot map, verifies per user that no privilege was lost or invented, prints `Migration 002 verified: ...`, and refuses to run twice.

#### Account & privacy settings (migration 003)

Phase 5 adds `users.anonymous_leaderboard BOOLEAN NOT NULL DEFAULT FALSE` for the "Show my handle as Anonymous" setting. The migration is additive and idempotent, and the API keeps serving the leaderboard before it runs (everyone shown), so the server can stay up:

```powershell
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\003_phase5_account_privacy.sql
```

It prints `Migration 003 verified: ...`. Until it is applied, `PATCH /api/auth/me` with `anonymous_leaderboard` returns `503`; display name and password changes work either way.

#### Session revocation (migration 010)

Adds `revoked_tokens` (signed-out session ids, kept until each token expires) and `users.tokens_valid_after`. Logout is then remembered across restarts and workers, and changing a password signs out every other session of that account (the response carries a fresh `token` for the current device). Additive and idempotent; before it runs, logouts are only remembered by the current process and password changes leave other sessions valid (the server logs a warning):

```powershell
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\010_session_revocation.sql
```

It prints `Migration 010 verified: ...`.

#### Item stock & Sold Out (migration 011)

Phase 13 adds `tenant_items.stock_qty` (`NULL` = unlimited, the default for every existing item; `> 0` = tracked; `0` = Sold Out) with a `CHECK (stock_qty IS NULL OR stock_qty >= 0)` guard. `POST /api/pos/checkout` decrements tracked stock in the order's own transaction (`409` with a `stock` payload naming the item and what is left, and nothing deducted, when any line does not fit; idempotent replays never deduct again), and `POST /api/pos/reverse` restores it. Menus and stock are seller-private: the event endpoints only return a brand's items to its owner and to organizers. Additive and idempotent; before it runs, checkout ignores stock and setting a stock count returns `503`:

```powershell
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\011_phase13_item_stock.sql
```

It prints `Migration 011 verified: ...`.

#### Backend hardening (migration 005)

Phase 9 adds the `idempotency_keys` table (checkout `Idempotency-Key` replay cache, 24-hour TTL), verifies the one-booth-stamp-per-visitor unique index, adds `(event_id, created_at DESC)` indexes for transactions and meetups, renames the role labels to **Visitor** / **Tenant**, and replaces the `kyuufest` placeholder description. It is additive and idempotent, refuses to run (without deleting anything) if duplicate booth stamps exist, and the API keeps serving checkouts before it runs:

```powershell
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\005_phase9_backend_hardening.sql
```

It prints `Migration 005 verified: ...`.

#### Reusable Tenant profile (migration 007)

Phase 11 makes the Tenant brand account-level: `POST /api/tenants` creates it with no event, booth or ticket code, and each event booth is joined later via `POST /api/events/{event_id}/link-booth`. The migration only adds the optional `tenants.social_handle` column (additive, idempotent; no existing row changes). Name-only profiles work before it runs; sending a social handle returns `503` until it is applied. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_007.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\007_phase11_reusable_tenant.sql
```

#### Event date, time & location (migration 008)

Adds nullable `events.start_date` / `end_date` (`DATE`; `end_date` only for multi-day events), `event_time` and `venue_location` (free text), shown on `/events` cards and in `/admin`. It is additive and idempotent, and fills sample values for Comifuro Demo, Creators Super Fest 2024 and a locally created `kyuufest` only where the columns are still `NULL`. Events without these fields keep working before it runs; sending them returns `503` until it is applied:

```powershell
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\008_event_schedule_location.sql
```

#### External ticket holder verification (migration 009)

Phase 12 adds `event_ticketing_configs` (one per event), `ticket_verification_logs` (masked codes only) and nullable holder-snapshot columns on `event_participants`. It is additive and idempotent; verification stays off for every event until an organizer enables it in `/admin` → **Ticket Verification**. Every POS pass scan, Claim Receipt and external-ticket check-in then does a fresh lookup (no caching) through the built-in KYUUCON 2026 adapter, a config-driven Custom REST adapter, or the offline Mock.

Saved API keys and signing secrets are Fernet-encrypted with `TICKETING_MASTER_KEY` (see `.env.example`) and are never returned by the API. Without it, use the Mock provider or point the config at a `KYUUCON_*` / `TICKETING_*` env var. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_009.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\009_phase12_ticketing_verification.sql
```

#### Balanced scoring & supporter boards (migration 014)

Phase 17a ranks the event leaderboard by points instead of boosted Rupiah, so one expensive purchase cannot take Rank #1 on its own. `events` gets `stamp_bonus_points` (default `100`, once per booth), `spend_point_step` (default `2000`, Rupiah per +1 point) and `max_pointable_spend_per_booth` (default `100000`, `NULL` = no cap). It also adds `tenants.supporter_board_visibility` (`private` / `top3` / `top10`) and the `booth_supporter_perks` table. The migration is additive and idempotent. Points are computed from the sales whenever they are read, so existing sales and Dual-IDR totals stay as they are, and voids and rule changes apply at once. Before it runs, every event scores with the defaults and supporter boards stay private; changing those settings or opening the Supporters tab returns `503`. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_014.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\014_phase17a_scoring_and_supporters.sql
```

It prints `Migration 014 verified: ...`.

> **Live updates** (`GET /api/events/{event_id}/stream`) use an in-process pub/sub hub, so run a single uvicorn worker (the default) or add a shared broker before scaling out.

### 5. Start the Development Server

```powershell
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

Verify the server is running:

```powershell
Invoke-RestMethod http://localhost:8000/health
```

Expected response:

```json
{
  "status": "ok",
  "database": "connected"
}
```

Interactive OpenAPI docs are available at `http://localhost:8000/docs`.

---

## Connecting the Frontend

In the frontend root (`frontend/` or repository root), set `.env`:

```env
VITE_API_BASE_URL=http://localhost:8000
```

Start the frontend Vite dev server (`npm run dev`, typically on `http://localhost:5173` or `http://localhost:3000`). All requests from `apiClient.ts` will now route to FastAPI + PostgreSQL.

---

## Running Unit Tests

Run the pure-Python ledger, dual-IDR math, role and account-settings tests without needing a live database:

```powershell
pip install -r requirements-dev.txt
python -m pytest tests -q
```

(`python -m unittest discover -s tests -v` still runs the unittest-style files.)

The Phase 2 role and Phase 5 account integration tests (`tests/test_phase2_roles_db.py`, `tests/test_phase5_account_db.py`) also run when `RALLYPOS_TEST_DATABASE_URL` points at a **disposable** database whose name contains `test`. Each run drops and recreates that database's `public` schema, so never point it at real data:

```powershell
createdb -U postgres rallypos_test
$env:RALLYPOS_TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/rallypos_test"
python -m unittest discover -s tests -v
```

---

## Key Security & Business Rules Enforced Server-Side

- **Dual-IDR Privacy:** `actual_spent_idr` and `leaderboard_idr` are stored separately. `GET /api/events/{event_id}/leaderboard` never returns `actual_spent_idr`, and `GET /api/events` masks `actual_spent_idr` and `admin_void_pin` for non-owners/non-organizers.
- **Atomic Checkout & Idempotency:** `POST /api/pos/checkout` runs inside a PostgreSQL transaction (`FOR UPDATE` row locks). An optional `Idempotency-Key` header is claimed and its response stored in that same transaction (replay = identical response, different body = `409`), and `client_tx_id` (`transaction_uuid` alias supported) still de-duplicates offline queue replays, so retries never double-charge or double-award stamps. A 10-second duplicate-scan cooldown per visitor + booth still applies.
- **Server-Side Pricing:** catalog lines are priced from `tenant_items`; client unit prices and totals are never trusted.
- **One Stamp per Visitor per Booth:** enforced by a unique index; concurrent inserts use `ON CONFLICT DO NOTHING`.
- **PIN-Verified Reversals:** `POST /api/pos/reverse` verifies the event `admin_void_pin` in constant time (`hmac.compare_digest`), allows 5 wrong PINs per user per 60 seconds before answering `429`, restores `actual_spent_idr` and `leaderboard_idr`, and revokes stamps if remaining booth spend drops below `min_spend_for_stamp`.
- **Role-Based Access (Phase 2):** Every guard reads `user_role_assignments`: organizer endpoints need the global `organizer` role, booth endpoints `merchant` or `organizer`. A deferred constraint trigger keeps `active_view_mode = 'merchant'` limited to users holding the global `merchant` role.
- **Single-Claim Tickets:** `POST /api/events/{event_id}/check-in` locks ticket codes (`TKT-DEMO-BYR`, `TKT-DEMO-SLR`, and organizer-generated batches) with `FOR UPDATE` and mints unique `EV-XXXXXX` Event Pass IDs.
