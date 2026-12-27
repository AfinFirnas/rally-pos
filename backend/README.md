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
pip install -r requirements.txt -c requirements.lock
```

#### Dependencies

`requirements.txt` sets the lowest versions without known vulnerabilities; `requirements.lock` pins the exact set the tests ran with, including indirect packages. Always install with `-c requirements.lock`, so a new machine gets the same versions. To update, install without the lock into a fresh environment, run the tests, and write the new versions into the lock:

```powershell
pip install --upgrade -r requirements.txt
python -m pytest tests -q
pip freeze
```

Check both sides now and then: `pip install pip-audit` and `pip-audit -r requirements.lock` here, `npm audit` in `frontend/`.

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

> **Note:** When `http://localhost:5173` is configured in `CORS_ORIGINS`, the server also permits `http://localhost:3000`, `http://127.0.0.1:5173`, and `http://127.0.0.1:3000` for local Vite development flexibility (only with `APP_ENV=development`). `*` is refused: list the exact addresses of the app.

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

Saved API keys and signing secrets are Fernet-encrypted with `TICKETING_MASTER_KEY` (see `.env.example`) and are never returned by the API. Without it, use the Mock provider (development only) or point the config at a `KYUUCON_*` / `TICKETING_*` env var. The sign-in secrets and the master key can never be used that way, and a key from the environment is only sent to KYUUCON itself or to a host listed in `TICKETING_ENV_KEY_HOSTS`. Changing the ticketing address asks for the key again. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_009.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\009_phase12_ticketing_verification.sql
```

#### Supporter boards (migration 014)

Phase 17a adds `tenants.supporter_board_visibility` (`private` / `top3` / `top10`) and the `booth_supporter_perks` table. It also added the points rules `stamp_bonus_points`, `spend_point_step` and `max_pointable_spend_per_booth` to `events`; Phase 20 retired them, and the API no longer reads or writes them. The migration is additive and idempotent. Before it runs, supporter boards stay private, and changing that setting or opening the Supporters tab returns `503`. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_014.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\014_phase17a_scoring_and_supporters.sql
```

It prints `Migration 014 verified: ...`.

#### Digital photo packs & My Collection (migration 015)

Phase 17b lets a booth sell photo albums and gives buyers a permanent **My Collection**. It adds `digital_albums`, `digital_album_photos` and `digital_entitlements`, plus `tenant_items.item_type` (`physical` / `digital` / `bundle`) and `digital_album_id`, a `digital_album_id` snapshot on `transaction_items`, and `tenants.storage_quota_mb` (`NULL` = `DEFAULT_BOOTH_QUOTA_MB`). It is additive and idempotent; existing items become `physical`, selling keeps working before it runs, and photo pack requests answer `503` until then. Back up first:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_015.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\015_phase17b_digital_photo_packs.sql
```

It prints `Migration 015 verified: ...`. The files themselves are not in the database, see **Photo Pack Storage** below.

#### Security hardening (migration 016)

Phase 18 adds `rate_limits` (attempt counters shared by all API workers; only keyed hashes, no addresses or emails) and `deleted_photo_files` (deleted photos whose upload link still works on R2). It is additive and idempotent. Until it is applied, attempts are counted by each server process alone, and a restart forgets them. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_016.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\016_phase18_security_hardening.sql
```

It prints `Migration 016 verified: ...`.

#### Ticketless events & fanmeet boards (migration 017)

Phase 19 adds `events.check_in_mode` (`open` / `ticket_required`), a permanent `users.user_qr_code`, the fanmeet goal and tiers on `tenants`, the `top20` visibility, and two rollup tables, `booth_supporter_standings` and `event_user_standings`, filled from the existing completed sales. Existing events become `open`, except those with external ticket verification, which stay `ticket_required`. No sale, stamp or total changes.

Update the API first, then run the migration. Until it has run, selling works as before, events stay ticket-only, and leaderboards and fanmeet pages answer `503`. It needs migration 016, runs in one transaction and is idempotent until migration 018, which changes one of its tables; after that, run 018 again to rebuild the event leaderboard. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_017.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\017_phase19_ticketless_and_fanmeet.sql
```

It prints `Migration 017 verified: ...`.

#### All-Rupiah leaderboards (migration 018)

Phase 20 ranks the event leaderboard by confirmed Rupiah, like the booth boards: `(total_spend_idr DESC, unique_stamps DESC, first_tx_at ASC, user_id ASC)`. There are no points, streak multiplier or booth caps any more. The migration drops `event_user_standings.total_points`, recounts every visitor from the completed sales and replaces the covering index `idx_event_standings_rank`. No sale, stamp or pass changes. The columns `events.stamp_bonus_points`, `events.spend_point_step`, `events.max_pointable_spend_per_booth` and `event_participants.streak_expires_at` stay, marked as deprecated, so nothing is lost; the API ignores them.

Update the API first, then run the migration. Until it has run, selling, claiming, voiding and fanmeet pages work as before, and the event leaderboard answers `503`. It needs migration 017, runs in one transaction and can run again at any time. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_018.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\018_phase20_all_rupiah_leaderboards.sql
```

It prints `Migration 018 verified: ...`.

#### Email verification codes (migration 019)

Phase 21 adds `users.email_verified_at` and the table `email_otp_codes`. Every account that exists when the migration runs counts as verified, so nobody is locked out. New accounts start unverified and get a session only after entering the 6-digit code from their email.

Update the API first, then run the migration. Until it has run, existing accounts sign in as before and new sign-ups answer `503`. It runs in one transaction and can run again at any time without verifying accounts that are still waiting. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_019.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\019_phase21_email_otp_verification.sql
```

It prints `Migration 019 verified: ...`. Then set up Gmail below.

#### Password reset codes (migration 020)

Phase 23 adds *Forgot password?*, which emails a 6-digit code through the same service. The migration only lets `email_otp_codes.purpose` also be `reset_password`; no account, password or sale changes.

It works in either order with the API update. Until it has run, everything works as before and *Forgot password?* answers `503`. It needs migration 019, runs in one transaction and can run again at any time. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_020.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\020_phase23_password_reset_otp.sql
```

It prints `Migration 020 verified: ...`.

#### Cashier Mode locks (migration 021)

Phase 25 lets a seller lock a phone or tablet to their booth before handing it to a helper. The migration adds the table `cashier_mode_locks`, one row per locked device; no account, booth, sale or total changes.

It works in either order with the API update. Until it has run, everything works as before and *Lock Cashier Mode* answers `503`. It needs migration 020, runs in one transaction and can run again at any time. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_021.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\021_phase25_cashier_mode.sql
```

It prints `Migration 021 verified: ...`.

#### Event banners (migration 022)

Phase 26 lets organizers upload a banner image per event. The migration adds three nullable columns to `events`: `banner_storage_key`, `banner_size_bytes` and `banner_updated_at`. No event, booth, sale or total changes; every event keeps its drawn artwork until somebody uploads a banner.

It works in either order with the API update. Until it has run, everything works as before and an upload answers `503`. It needs migration 021, runs in one transaction and can run again at any time. Back up first, then:

```powershell
pg_dump -U postgres -d rallypos -Fc -f rallypos_before_022.dump
psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\022_phase26_event_banner.sql
```

It prints `Migration 022 verified: ...`.

The API update needs two new packages, Pillow and python-multipart. Install them **before** restarting the API, which does not start without them:

```powershell
pip install -r requirements.txt -c requirements.lock
```

#### Encrypted Void PINs (one-time script)

Void PINs are stored encrypted, with a key derived from `TICKETING_MASTER_KEY`, so a copy of the database does not give them away. Organizers still see a PIN in the Organizer Console, and booths type the same PIN as before. There is no schema change: `events.admin_void_pin` holds `enc:v1:...` instead of the digits.

New and changed PINs are encrypted by the API. PINs from before keep working as plain text until this script encrypts them. Update and restart the API **first**: an older version can't read encrypted PINs. Back up, then from `backend/`:

```powershell
python scripts\encrypt_void_pins.py
python scripts\encrypt_void_pins.py --apply
```

It uses `backend/.env`, like the API. The first command only shows the database and how many PINs it would encrypt; the second saves all of them or none. It never prints a PIN, names the events that still have the old default one, and can run again at any time.

- Backups from before still hold the plain PINs. Keep them private, or set new PINs in Edit Event.
- To change `TICKETING_MASTER_KEY`, put the new key first and keep the old one after a comma. Without the old key a PIN reads as *not set*: set a new one in Edit Event. The same goes for an event copied from a server with another key.

> **Live updates** (`GET /api/events/{event_id}/stream`) use an in-process pub/sub hub, so run a single uvicorn worker (the default) or add a shared broker before scaling out.

#### Send the codes with Gmail

With `APP_ENV=development` no email is sent: the code appears in the server's log (`EMAIL_DELIVERY_MODE=console`). To send real emails:

1. Sign in to the Gmail account that should send them. A separate account for RallyPOS is safer than a personal one.
2. Turn on **2-Step Verification** at <https://myaccount.google.com/security>. App Passwords do not exist without it.
3. Open <https://myaccount.google.com/apppasswords>, name the password `RallyPOS` and press **Create**. Google shows 16 letters once. Google Workspace administrators can forbid App Passwords; then use another account.
4. Put this in `backend/.env`:

   ```env
   EMAIL_DELIVERY_MODE=smtp
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=465
   SMTP_USERNAME=your.account@gmail.com
   SMTP_APP_PASSWORD=abcd efgh ijkl mnop
   SMTP_FROM_NAME=RallyPOS
   SMTP_FROM_EMAIL=your.account@gmail.com
   ```

   Spaces in the App Password do not matter. If the network blocks port 465, use `SMTP_PORT=587` (STARTTLS).
5. Restart the API and create an account with an address you can read.

If no email arrives, the server's log says why, without the password:

| Log | What to do |
| --- | --- |
| `Email is not set up. Missing in backend/.env: ...` | Fill in the settings it names. |
| `The SMTP server refused SMTP_USERNAME / SMTP_APP_PASSWORD` | Create a new App Password. The normal Gmail password never works here. |
| `Verification email not sent: TimeoutError` | The network blocks the port: try the other one. |

A personal Gmail account sends about 500 emails a day, Google Workspace about 2,000. For a larger event use an email provider: any SMTP server works with the same settings. Changing the Google password deletes its App Passwords.

### 5. Start the Development Server

```powershell
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

Only this computer can reach it. To test from a phone, use a network you trust (not the event's Wi-Fi), start it with `--host 0.0.0.0`, run the app with `npm run dev:lan`, and add the app's address (e.g. `http://192.168.1.20:3000`) to `CORS_ORIGINS`.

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

Interactive OpenAPI docs are available at `http://localhost:8000/docs` (only with `APP_ENV=development`).

---

## Production Checklist

### A clean production database

`scripts\setup-production-db.ps1` creates the database without any demo data. It needs PostgreSQL 16+ on the server and asks for the `postgres` password. From the project folder:

```powershell
powershell -ExecutionPolicy Bypass -File backend\scripts\setup-production-db.ps1
```

It creates a database user that owns only this database, loads `schema.sql` (never `seed.sql`), checks that the result is complete and empty, and writes `backend\.env` with new random secrets. It stops when the database already exists, and never overwrites a `backend\.env`: the new values then go to `backend\.env.new`. No migrations are needed afterwards.

Set `CORS_ORIGINS`, `ALLOWED_HOSTS` and the `SMTP_*` values in that file and start the API. Nobody can create events yet: sign up in the app, enter the emailed code, then make that account the organizer:

```powershell
powershell -ExecutionPolicy Bypass -File backend\scripts\setup-production-db.ps1 -GrantOrganizer you@example.com
```

`-Database`, `-AppUser`, `-DbHost`, `-Port`, `-AdminUser` and `-PgBin` change the defaults.

**API**

- [ ] `APP_ENV=production`, a random `JWT_SECRET` of 32+ characters, `TICKETING_MASTER_KEY` set and backed up apart from the database (without it no event can be created and no Void PIN read), `ALLOW_DEMO_LOGIN` unset. Demo accounts and demo ticket codes from `seed.sql` do not belong in a production database.
- [ ] `CORS_ORIGINS=https://pos.example.com` (the app, exactly) and `ALLOWED_HOSTS=api.example.com` (the API; include the name your health checks use).
- [ ] TLS in front of the API. It sends `Strict-Transport-Security` in production, so browsers then insist on https.
- [ ] Behind a reverse proxy, start uvicorn so that it sees real visitor addresses. Otherwise all visitors share one sign-in limit:

  ```powershell
  uvicorn app.main:app --host 127.0.0.1 --port 8000 --proxy-headers --forwarded-allow-ips "127.0.0.1" --no-server-header
  ```

  `--forwarded-allow-ips` is the address of **your proxy**, never `*`: with `*` anybody can invent an address and slip past the limits. If the proxy limits request bodies, allow at least 9 MB for `POST /api/events/*/banner`; nginx allows 1 MB unless `client_max_body_size` says otherwise.
- [ ] The database user owns only this database (no superuser), and PostgreSQL is not reachable from the internet.
- [ ] Migrations up to 022 applied and `scripts\encrypt_void_pins.py --apply` run (a database made with the script above needs neither).
- [ ] `EMAIL_DELIVERY_MODE=smtp` with the `SMTP_*` settings, tried with a real sign-up. Without them nobody new can sign up. The sender's daily limit covers the visitors you expect.
- [ ] `ENABLE_GOOGLE_SSO` unset or `false`.
- [ ] `ENABLE_BOUNTIES` unset or `false`, the same as `VITE_ENABLE_BOUNTIES` in the frontend build. Off means the bounty endpoints answer `404` and no booth shows or pays one. The stored bounty columns are kept.
- [ ] No event still has the old default Void PIN, which every booth could read on its own void screen. New events get a random one. `python scripts\encrypt_void_pins.py` lists the events that still have it; set a new one in Organizer Console → Events → Edit Event.

**App (the files in `frontend/dist`)**

`npm run build` writes a Content-Security-Policy into `index.html` that names your API (`VITE_API_BASE_URL`), so build once per environment. These headers have to come from the web server or hosting provider:

```text
Content-Security-Policy: frame-ancestors 'none'
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=(), usb=()
Strict-Transport-Security: max-age=31536000
```

`npm run preview` sends the same headers (without the last one) to try the built app locally. Never put `npm run dev` on a public address.

**Photos on R2:** a private bucket, a token for that bucket only, and the CORS policy below, including `If-None-Match`.

---

## Photo Pack Storage

Photo files never pass through a JSON endpoint. The API checks the limits and the caller's rights, then returns a signed link that works for 5 minutes; the browser uploads to it or downloads from it directly.

| Variable | Default | Meaning |
| --- | --- | --- |
| `STORAGE_BACKEND` | `local` | `local` (files on this machine) or `r2` (Cloudflare R2) |
| `LOCAL_STORAGE_DIR` | `./storage/digital_packs` | Folder for `local`, relative to `backend/`; git-ignored |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` | empty | Required for `r2` |
| `MAX_PHOTO_UPLOAD_MB` | `50` | Largest single photo |
| `DEFAULT_BOOTH_QUOTA_MB` | `1000` | Space per brand; organizers can override it per brand in `/admin` → **Storage** |
| `MAX_PHOTOS_PER_ALBUM` | `60` | Photos in one pack |
| `MAX_STORAGE_BYTES` | `9500000000` | Ceiling for all brands together, below R2's 10 GB free tier |
| `SIGNED_URL_TTL_SECONDS` | `300` | Lifetime of upload, preview and download links |

1 MB is 1,000,000 bytes. Usage counts the master and preview size of every photo, including uploads that are still running; an upload that never finishes gives its space back after two hours, when the next upload starts. An upload link creates a file once and never replaces one. R2 links cannot be withdrawn, so a photo deleted within minutes of its upload keeps counting until its link has expired.

**Event banners** are kept in the same storage, under `events/<event id>/banner/`. They are the one upload that passes through the API: it checks the image, strips its metadata and stores it as WebP, at most 1600×1200. Banners are public, so the API also serves them, without a signed link; the bucket stays private. They count toward `MAX_STORAGE_BYTES` but toward no brand's quota.

### Production: Cloudflare R2

1. Create a bucket and leave it **private** (no `r2.dev` URL, no custom domain).
2. Create an R2 API token with **Object Read & Write** for that bucket only, and fill in the four `R2_*` variables with `STORAGE_BACKEND=r2`.
3. Under the bucket's **Settings → CORS policy**, allow the web app's origin. Without it browsers block uploads and **Download All (.zip)**:

```json
[
  {
    "AllowedOrigins": ["https://your-rallypos-domain.example"],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedHeaders": ["Content-Type", "If-None-Match"],
    "MaxAgeSeconds": 3600
  }
]
```

A link that was already handed out keeps working until it expires, also after a void: at most `SIGNED_URL_TTL_SECONDS`. `boto3` is only imported for `r2`, so `local` works without it and without any key.

---

## Connecting the Frontend

In the frontend root (`frontend/` or repository root), set `.env`:

```env
VITE_API_BASE_URL=http://localhost:8000
```

Start the frontend Vite dev server (`npm run dev`, on `http://localhost:3000`; `npm run dev:lan` also opens it to your network). All requests from `apiClient.ts` will now route to FastAPI + PostgreSQL.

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

- **Spend Totals & Privacy:** `total_spend_idr` is the sum of a visitor's completed sales at an event, and the only thing the leaderboard ranks by. `GET /api/events/{event_id}/leaderboard` returns it with `gap_to_next_rank_idr`, without the name, photo or account id of anonymous visitors. `GET /api/events` masks the private counters `actual_spent_idr` and `leaderboard_idr`, and `admin_void_pin`, for non-owners/non-organizers: a masked counter reads `0`, so apps must show `total_spend_idr`.
- **Atomic Checkout & Idempotency:** `POST /api/pos/checkout` runs inside a PostgreSQL transaction (`FOR UPDATE` row locks). An optional `Idempotency-Key` header is claimed and its response stored in that same transaction (replay = identical response, different body = `409`), and `client_tx_id` (`transaction_uuid` alias supported) still de-duplicates offline queue replays, so retries never double-charge or double-award stamps. A 10-second duplicate-scan cooldown per visitor + booth still applies.
- **Server-Side Pricing:** catalog lines are priced from `tenant_items`; client unit prices and totals are never trusted.
- **One Stamp per Visitor per Booth:** enforced by a unique index; concurrent inserts use `ON CONFLICT DO NOTHING`.
- **PIN-Verified Reversals:** `POST /api/pos/reverse` decrypts the event `admin_void_pin` (stored encrypted) and compares it in constant time (`hmac.compare_digest`), allows 5 wrong PINs per user per 60 seconds and 20 per hour before answering `429`, counted for all API workers together, restores `actual_spent_idr` and `leaderboard_idr`, and revokes stamps if remaining booth spend drops below `min_spend_for_stamp`.
- **Ticketless Events (Phase 19):** at an `open` event the first confirmed sale or claimed receipt creates the visitor's pass in its own transaction. Visitors can never report spend themselves: only a booth's sale or a single-use Claim QR (locked with `FOR UPDATE`) counts. The User QR is returned to its owner only.
- **Standings (Phase 19):** `services/standings_service.py` recomputes the rows of the one affected visitor from their completed sales inside every sale, claim, revoke and void. Nothing is added or subtracted, so totals cannot drift. Fanmeet pages are public, use fixed column lists, and return no counts, totals or names while a booth keeps its board private.
- **Photo Packs (Phase 17b):** `/api/collection/*` needs an active entitlement for that album (or owning its booth); unpaid, revoked and unknown packs all answer the same `403`. Entitlements are written in the sale's or claim's own transaction and revoked by a void. Album titles, photo counts and previews never appear on public or visitor endpoints, and organizers see storage sizes only.
- **Cashier Mode (Phase 25):** a locked device holds a session for one booth at one event, which works only while its lock exists. Every signed-in endpoint refuses it (`403 CASHIER_MODE_LOCKED`) unless it opts in with `get_user_or_cashier` / `require_booth_or_cashier` and checks the booth, so a new endpoint is closed to helpers by default. The answers a helper does get leave out booth totals, supporter totals, Fanmeet Settings, the account's email and User QR, and any organizer role. The PIN is stored as an HMAC: 5 wrong tries in a row wait 60 seconds, 20 an hour is the limit. The account password always unlocks.
- **Role-Based Access (Phase 2):** Every guard reads `user_role_assignments`: organizer endpoints need the global `organizer` role, booth endpoints `merchant` or `organizer`. A deferred constraint trigger keeps `active_view_mode = 'merchant'` limited to users holding the global `merchant` role.
- **Single-Claim Tickets:** `POST /api/events/{event_id}/check-in` locks ticket codes (`TKT-DEMO-BYR`, `TKT-DEMO-SLR`, and organizer-generated batches) with `FOR UPDATE` and mints unique `EV-XXXXXX` Event Pass IDs. Wrong codes are limited per account and per address.
- **Email Codes (Phase 21):** a new account has no session until its 6-digit code is entered. Codes are stored as an HMAC, last 10 minutes, work once and lock after 5 wrong tries; a new one ends the earlier ones. 60 seconds between codes, 5 in 15 minutes per address. A KYUUCON sign-in skips the code only if KYUUCON verified the address. Google sign-in is off (`404`).
- **Rate Limits (Phase 18):** sign-in, registration, password changes, SSO, ticket codes, Void PINs, claims, pass lookups and meetup posts are limited in `app/limits.py`. The `Retry-After` header says how long to wait.
- **Who Sees What (Phase 18):** signed-out callers get the basic details of active events only; booths see their own sales and the visitors they served, without pass codes; people who chose Anonymous appear under a different random id per event. A booth menu needs a check-in.
- **Outgoing Requests (Phase 18):** ticketing endpoints must be public `https://` addresses. The address is checked and then used for that very connection, redirects are not followed, and answers over 256 KB are refused.
- **Responses (Phase 18):** security headers on every answer, request bodies up to 2 MB (8 MB for a banner, and only organizers can send one), and errors that never show a query, a path or the value that was sent.
