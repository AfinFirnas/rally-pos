# RallyPOS Frontend REST API Contract

Base URL is configured via `VITE_API_BASE_URL` (e.g., `http://localhost:8000`).  
When `VITE_API_BASE_URL` is unset or unreachable (`Failed to fetch`), `src/services/apiClient.ts` automatically falls back to a standalone local mock adapter backed by `src/db/seed.ts`, `src/lib/ledgerEngine.ts`, `src/lib/offlineQueue.ts`, and `localStorage`.

---

## Global Conventions

### Headers
- `Content-Type: application/json`
- `Authorization: Bearer <token>` (attached automatically on all requests when a JWT token is stored)

### Error Responses (HTTP 4xx / 5xx)
```json
{
  "error": "Human-readable error message",
  "message": "Optional alternative error message"
}
```
Note: `apiClient.ts` only triggers the local mock fallback on network/reachability errors (`TypeError: Failed to fetch`). Domain errors (`400`, `401`, `403`, `404`, `409`, `422`) are thrown to the UI and displayed inline.

### Shared Model Fields

#### Booth Data Model (Phase 1)

A merchant's **brand** is global and persistent; each event they join gets its own **booth** row. Menus belong to the brand and are reused at every event; every sale stores immutable receipt lines.

| Entity | Table | Key fields | Notes |
|---|---|---|---|
| `Tenant` | `tenants` | `id`, `owner_user_id`, `brand_name`, `description`, `default_stamp_image_url` | Global brand. One user can own several (unique per owner, case-insensitive name). Brand fields moved here from `users` (`merchant_brand_name` / `merchant_bio` no longer exist). |
| `TenantEvent` | `tenant_events` | `id`, `tenant_id`, `event_id`, `booth_number`, `stamp_image_url`, `event_sales_idr`, `unique_stamps_count`, `total_buyers`, bounty fields | A brand's booth in one event. `UNIQUE (event_id, tenant_id)`; booth numbers unique per event **case-insensitively**. `stamp_image_url` is an optional per-event override (falls back to the brand default); `cold_bounty_multiplier` may be `null` (falls back to the event's). |
| `TenantItem` | `tenant_items` | `id`, `tenant_id` (= brand), `item_name`, `price_idr`, `sort_order`, `is_active`, `stock_qty` | Reusable global menu. Phase 13 (migration 011): `stock_qty` `null` = unlimited, `> 0` = tracked, `0` = Sold Out; set / clear it on item create & `PATCH` (negatives `422`). Checkout takes stock atomically (`409` + `stock: {code: "OUT_OF_STOCK", tenant_item_id, item_name, requested_qty, available_qty}` when short, nothing deducted); void restores it; checkout & void responses carry `stock_items`. **Seller-private:** event endpoints return a brand's items only to its owner and organizers, never to visitors. |
| `Transaction` | `transactions` | `tenant_event_id`, amounts, `status`, …, `items: TransactionItem[]` | Booked against a booth. `item_summary` JSON is gone; receipts are `items`. |
| `TransactionItem` | `transaction_items` | `id`, `transaction_id`, `tenant_item_id` (nullable), `item_name_snapshot`, `unit_price_idr`, `quantity`, `subtotal_idr`, `created_at` | **Immutable** snapshot of what was charged. Menu edits never change it; voids only set `transactions.status = 'voided'`. `tenant_item_id` is `null` for ad-hoc "Custom Amount" lines (or after the menu item is deleted). `subtotal_idr = unit_price_idr × quantity`. |
| `Stamp` | `stamps` | `tenant_event_id` | `null` only for the check-in stamp (Stamp #1). |

UI code joins a booth with its brand as `EventBooth` (`TenantEvent` + `owner_user_id`, `brand_name`, `description`, `resolved_stamp_image_url`), see `src/lib/booths.ts`.

Existing databases are upgraded with `backend/sql/migrations/001_phase1_tenant_events_and_tx_items.sql`: legacy per-event `tenants` rows become `tenant_events` **with the same ids** (so legacy booth ids in URLs and offline queues keep working), and `item_summary` JSON is backfilled into `transaction_items`. Older Demo Mode `localStorage` saves are migrated the same way on load (`src/lib/demoMigration.ts`).

**`Event.meetup_locations`** (`string[]`, always at least 1 entry)
Organizer-configured meetup spots offered in the Meetup board's location picker (booths are appended client-side as `Booth <number> (<brand name>)`). Defaults to `["Main Stage", "Photo Zone A", "Cosplay Lounge", "Food Court"]`. Independent of `venue_zones`, which is no longer used for meetups.

**`TenantEvent.total_buyers`** (`integer`, server-computed, read-only)
Distinct buyers (`participant_id`) with at least one **completed** (non-voided) transaction at the booth (`tenant_event_id`). Returned on **every** `TenantEvent` payload (bootstrap, event detail, check-in, POS checkout/reverse, booth and organizer endpoints), so it is accurate immediately after a sale or void without re-fetching. Backed by the `transactions (tenant_event_id, status, created_at)` index. Powers Merchant Booth Analytics. The Organizer Floor Traffic Radar has its own endpoint, `GET /api/organizer/events/:eventId/floor-traffic`. Not to be confused with `unique_stamps_count`, which still tracks booth stamps unlocked by purchases meeting `min_stamp_spend_idr`.

---

## 1. Authentication & Session

### `POST /api/auth/login`
The answer is the same `401` for an unknown email and a wrong password. Repeated failures answer `429` with `Retry-After` (see *Request limits*).
Authenticate a user with email and password.

**Request Body:**
```json
{
  "email": "attendee@example.com",
  "password": "secret-password"
}
```

**Response (`200 OK`):**
```json
{
  "token": "eyJhbGciOiJIUzI1NiIs...",
  "user": {
    "id": "uuid",
    "email": "attendee@example.com",
    "username": "AkiraCosplay",
    "password_hash": "",
    "roles": ["buyer"],
    "event_roles": [],
    "is_merchant": false,
    "is_admin": false,
    "active_view_mode": "buyer",
    "lifetime_actual_spent_idr": 0,
    "lifetime_sales_idr": 0,
    "events_count": 1,
    "earned_badges": [],
    "created_at": "2025-05-01T10:00:00.000Z",
    "updated_at": "2025-05-01T10:00:00.000Z"
  }
}
```

**Unverified email (`403`, Phase 21):** the password was right, but the account still has to enter its code. The body has `"code": "EMAIL_NOT_VERIFIED"` and the fields of the register answer below, so the app can open the code screen. A code is sent if none is waiting.

### `POST /api/auth/register`
Create a new Attendee account (defaults to `active_view_mode: "buyer"`) and email it a 6-digit code. There is no session yet. Passwords need at least 8 characters (`422`).

**Request Body:**
```json
{
  "email": "new.attendee@example.com",
  "username": "MikuFan99",
  "password": "password123"
}
```

**Response (`201 Created`):**
```json
{
  "verification_required": true,
  "email": "new.attendee@example.com",
  "verification_token": "eyJhbGciOiJIUzI1NiIs...",
  "code_sent": true,
  "expires_in_seconds": 600,
  "resend_available_in_seconds": 60
}
```
`verification_token` names this sign-up for 24 hours. It is not a session: send it with the two calls below. `code_sent` is `false` when the email could not be sent; offer *Resend*.

### `POST /api/auth/verify-email-otp`
Body: `{ "email": "...", "otp": "012345", "verification_token": "..." }`. Verifies the email and answers like login (`{ token, user }`).

Errors have a `code`: `400 OTP_INVALID` (with `attempts_left`), `400 OTP_EXPIRED`, `400 OTP_LOCKED` (5 wrong codes), `409 SIGN_UP_ENDED` (register again), `409 EMAIL_ALREADY_VERIFIED` (sign in).

### `POST /api/auth/resend-email-otp`
Body: `{ "email": "...", "verification_token": "...", "new_email": "optional corrected address" }`. Sends a new code; earlier ones stop working. Response: `{ "ok": true, "email": "...", "expires_in_seconds": 600, "resend_available_in_seconds": 60 }`.

Errors: `429 OTP_COOLDOWN` / `429 OTP_RATE_LIMITED` with `retry_after_seconds`, `409 EMAIL_TAKEN`, `503 EMAIL_SEND_FAILED` / `503 EMAIL_UNAVAILABLE`.

### `POST /api/auth/forgot-password`
Body: `{ "email": "..." }`. Emails a 6-digit reset code if the account exists. The answer is the same either way:

```json
{
  "ok": true,
  "message": "If an account exists for that email, we sent a 6-digit reset code.",
  "expires_in_seconds": 600,
  "resend_available_in_seconds": 60
}
```

Errors, also the same for unknown addresses: `429 OTP_COOLDOWN` / `429 OTP_RATE_LIMITED` with `retry_after_seconds`, `503` when email is not set up or migration 020 is missing.

### `POST /api/auth/reset-password`
Body: `{ "email": "...", "code": "012345", "new_password": "..." }`. The password follows the same rules as registration. Success ends every earlier session, marks the email as verified and returns no token: `{ "ok": true, "message": "Your password has been changed. Sign in with the new one." }`.

Every refused code (wrong, expired, used, locked after 5 tries, unknown email) is the same `400 OTP_INVALID`. Sign-up codes do not work here, and reset codes do not verify a sign-up.

### `/api/auth/google`, `/api/auth/google/start`, `/api/auth/google/callback`
`404 GOOGLE_SSO_DISABLED` while `ENABLE_GOOGLE_SSO=false`, the default. The app hides its button unless `VITE_ENABLE_GOOGLE_SSO=true`.

### `POST /api/auth/demo`
Launch an interactive demo account session (optional server support; handled locally if absent).

**Request Body:**
```json
{
  "preset": "fresh_buyer"
}
```
`preset` is one of `"fresh_buyer" | "active_buyer" | "merchant" | "admin"`.

**Response (`200 OK`):**
```json
{
  "token": "eyJhbGciOiJIUzI1NiIs...",
  "user": { "...User" }
}
```

### `GET /api/auth/me`
Fetch the currently authenticated user profile from the Bearer token.

**Response (`200 OK`):**
```json
{
  "user": { "...User" },
  "cashier": null
}
```
`cashier` is the booth this device is locked to, or `null`; see Cashier Mode below.

### `POST /api/auth/logout`
Invalidate the current session token.

**Response (`200 OK`):**
```json
{
  "ok": true
}
```

### Cashier Mode (Phase 25, migration 021)
A seller locks a device to their booth before handing it to a helper. The lock is a session: its token carries `cashier_mode: true`, `cashier_lock_id`, `cashier_event_id` and `cashier_brand_id`, and works only for that booth and only while the lock exists.

#### `POST /api/auth/cashier-lock`
Body: `{ "event_id": "event-uuid", "pin": "4826" }`, the PIN exactly 4 digits (`422` otherwise). The full session it was called with ends at once.

```json
{
  "token": "eyJhbGciOiJIUzI1NiIs...",
  "user": { "...User" },
  "cashier": {
    "event_id": "event-uuid",
    "event_name": "Comifuro",
    "brand_id": "brand-uuid",
    "brand_name": "Kitsune Ink Studio",
    "booth_id": "booth-uuid",
    "booth_number": "A-01",
    "locked_at": "2026-12-27T03:00:00Z"
  }
}
```
`403 CASHIER_BOOTH_REQUIRED` without a booth at that event, `503 CASHIER_MODE_UNAVAILABLE` until migration 021 is applied.

#### `POST /api/auth/cashier-unlock`
Body: `{ "pin": "4826" }` or `{ "password": "..." }` (the account password). Returns a normal `{ token, user }`.

| Answer | Meaning |
| --- | --- |
| `403 CASHIER_PIN_INVALID` | Wrong PIN; `attempts_left` says how many tries remain. |
| `429 CASHIER_PIN_COOLDOWN` | 5 wrong PINs in a row; `retry_after_seconds` counts down from 60. The password still works. |
| `403 CASHIER_PASSWORD_INVALID` | Wrong password. |
| `400 CASHIER_NO_PASSWORD` | The account only signs in with KYUUCON or Google. |
| `409 CASHIER_NOT_LOCKED` | This is a normal session. |
| `401` | The lock is gone (unlocked, expired, or the booth was removed): sign in again. |

#### What a locked device can call
Everything else that needs a session, sign-out included, answers `403 CASHIER_MODE_LOCKED`, and so does any other event or booth.

- `GET /api/auth/me`: `email` and `user_qr_code` are `""`, the lifetime totals `0`, and there is no organizer role.
- `GET /api/events` and `GET /api/events/:eventId`: only its event, brand and booth (with totals of `0`), the menu, and the 25 latest orders of the booth with their visitors.
- `GET /api/events/:eventId/stream`, `.../participants/search` and `.../participants/lookup`.
- `POST /api/pos/checkout`, `POST /api/orders/:orderId/revoke-claim`, and `POST /api/pos/reverse`, always with the Void PIN.
- `GET /api/booths/:tenantEventId/supporters?scope=event`: `settings`, `total_spend_idr`, `transaction_count` and `items_count` are `null`.
- `PATCH /api/booths/:tenantEventId/supporters/:buyerUserId/perk?scope=event`.

#### User roles (Phase 2)

Roles come from `user_role_assignments` (catalog: `user_types`):

| Field | Meaning |
| --- | --- |
| `roles` | Global role codes, e.g. `["buyer", "merchant", "organizer"]`. Every user has `buyer`. |
| `event_roles` | Event-scoped roles: `[{ "event_id": "uuid", "role": "staff" }]`. |
| `is_merchant` / `is_admin` | Read-only, derived: `"merchant" in roles` / `"organizer" in roles`. Kept for older clients; the web app uses `roles`. |

Check-in grants roles from the ticket's `role_type` (a `user_types.code`): `buyer` -> `buyer`, `merchant` -> global `merchant`, `staff` -> `staff` for that event only. `organizer` tickets are rejected with `403`.

### `PATCH /api/auth/view-mode`
Switch between Attendee (`buyer`) and Booth (`merchant`) views for users holding the global `merchant` role.

**Request Body:**
```json
{
  "active_view_mode": "merchant"
}
```

**Response (`200 OK`):**
```json
{
  "user": { "...User" }
}
```

#### Account & privacy fields (Phase 5)
Every `User` also carries:
- `anonymous_leaderboard` (boolean, default `false`): when `true`, public leaderboards and TV displays show `"Anonymous"` instead of `username`. Ranking is unchanged.
- `has_password` (boolean): `false` for accounts that only sign in through Google (stored hash is a provider sentinel such as `OAUTH_...` / `GOOGLE_...`); clients hide Change Password for them.

### `PATCH /api/auth/me`
Update the caller's display name (`username`, alias `display_name`) and/or leaderboard privacy. Omitted fields stay unchanged; at least one is required. The session token stays valid and `GET /api/auth/me` returns the new values immediately.

Display name rules: whitespace trimmed and collapsed, 2-32 characters, no control characters, `"Anonymous"` reserved, unique case-insensitively.

**Request Body:**
```json
{
  "username": "Night Owl",
  "anonymous_leaderboard": true
}
```

**Response (`200 OK`):** `{ "user": { "...User" } }`

**Errors:** `409` name taken, `422` invalid name / empty body, `503` `anonymous_leaderboard` sent before migration 003 is applied.

### `POST /api/auth/change-password`
Verify the current password and store a new PBKDF2 hash.

**Request Body:**
```json
{
  "current_password": "old-password",
  "new_password": "new-password-123"
}
```

**Response (`200 OK`):** `{ "ok": true }`

**Errors:** `400` Google-only account (no password), `403` current password incorrect, `422` new password shorter than 8 / longer than 128 characters, only spaces, or equal to the current one.

Demo Mode does not change passwords: the client shows a "needs Synced mode" note instead.

---

## 2. Events & Bootstrap Hydration

### `GET /api/events`
Hydrate events directory, participant passes, booths, catalog items, stamps, transactions, ticket codes, meetup board messages, and public user profiles.

What it contains depends on the caller (Phase 18); everything else is left out or blank:

| Caller | Gets |
| --- | --- |
| Signed out | `events` that are active, nothing else |
| Visitor | events that are not drafts and their booths; passes and meetups of events they checked in to; their own stamps and receipts; no menus and nobody else's `qr_code` or `email` |
| Seller | the same, plus their own brand's menu, sales and stamps |
| Organizer | everything, including `admin_void_pin` and ticket codes |

People with `anonymous_leaderboard` appear as `"Anonymous"` to everyone but themselves and organizers. Their ids are replaced by ones that only work within that event.

Optional `?event_id=<uuid>` scopes the response to one event (its rows, the brands/menus of its booths, and the users they reference); the Event Hub uses it for live refreshes. Unknown ids return `404`.

Each `Event` includes `meetup_locations` and `banner_url` (`null` without a banner, see *Event banner* in section 6); each `TenantEvent` includes server-computed `total_buyers`; each visible `Transaction` includes its receipt `items` (see *Shared Model Fields*). Non-organizers only receive their own transactions (as buyer or as booth owner), so clients must not derive `total_buyers` from `transactions`.

**Response (`200 OK`):**
```json
{
  "events": [ { "...Event" } ],
  "participants": [ { "...EventParticipant" } ],
  "tenants": [ { "...Tenant (global brands)" } ],
  "tenant_events": [ { "...TenantEvent (event booths, with total_buyers)" } ],
  "tenant_items": [ { "...TenantItem (brand menus)" } ],
  "stamps": [ { "...Stamp" } ],
  "transactions": [ { "...Transaction" } ],
  "ticket_uids": [ { "...TicketUid" } ],
  "meetups": [ { "...EventChatMessage" } ],
  "users": [ { "...User" } ]
}
```

### `GET /api/events/:eventId/leaderboard`
Fetch the event leaderboard (privacy-safe: omits `actual_spent_idr`). Users with `anonymous_leaderboard = true` appear with `"username": "Anonymous"`, no photo and an id that is not their account id; ranking is computed before masking.

**Pure Rupiah (Phase 20, migration 018).** Ranked by `total_spend_idr`: the exact Rupiah of a visitor's completed sales at the event. No points, multiplier, bonus or per-booth cap. Ties go to more stamps, then the earliest first purchase, then the user id. Voided sales and unclaimed walk-ups count for nobody. Visitors without a purchase are listed after everybody who bought.

`gap_to_next_rank_idr` is the least extra spend that passes the visitor one rank ahead (`null` for #1).

Totals are kept in `event_user_standings` and recomputed from the visitor's own sales in the transaction of every sale, claim, revoke and void. Answers `503` until migrations 017 and 018 are applied.

`EventParticipant` payloads carry the same standing as `total_spend_idr`, `stamps_count`, `rank_position` and `gap_to_next_rank_idr` (all `null` when the endpoint does not compute them). Show `total_spend_idr` as a visitor's total, never `actual_spent_idr`: that one is masked to `0` for other people.

**Response (`200 OK`):**
```json
{
  "event_id": "event-uuid",
  "entries": [
    {
      "participant_id": "part-uuid",
      "event_id": "event-uuid",
      "user_id": "user-uuid",
      "username": "RizkyPatron",
      "total_spend_idr": 720000,
      "stamps_count": 8,
      "rank_position": 5,
      "gap_to_next_rank_idr": 80001,
      "avatar_url": null
    }
  ]
}
```

---

## 3. Event Check-In & Booth Setup

### Entry mode: `event.check_in_mode` (Phase 19)
| Value | Who can take part |
| --- | --- |
| `open` (default) | Any signed-in user. Their first sale (by User QR) or claimed receipt creates their Event Pass in the same transaction, with the check-in stamp. No ticket code. |
| `ticket_required` | Only users who checked in with a ticket code. |

Every account has a permanent **User QR**, `user.user_qr_code` (`RP-` and 12 hex digits). Only its owner ever receives it. Booths can scan it at every event.

A ticket stays optional at open events: checking in with one sets `participant.is_verified_attendee`, the **Verified Attendee** badge. External ticket verification (6b) does not change the mode: at an open event it only checks the tickets people add. Choose `ticket_required` yourself to require them. Passes created while an event was open stay valid after a switch.

### `POST /api/events/:eventId/check-in`
Claim an Event Ticket Code (`TKT-...`), mint a cryptographic `EV-XXXXXX` QR pass and unlock Stamp #1 (`stamp_type: "checkin"`). A **merchant** ticket also registers this event's booth (`TenantEvent`) for the caller's brand:

- **Returning merchant** (already owns a brand): the brand and its menu are reused; only a new `tenant_events` row is created. `brand_name` / `brand_description` are ignored. If the caller owns several brands, pass `tenant_id` to choose one (default: most recently updated brand).
- **First-time merchant**: a brand is created from `brand_name` (min 2 chars; defaults to `"<username>'s Booth"`) and `brand_description`.
- Already has a booth in this event: it is returned unchanged (idempotent).

`booth_number` is trimmed and upper-cased. If another booth in the **same event** already uses it (case-insensitive) the request fails with **`409 Conflict`** (`"Booth number \"A-01\" is already taken at this event. Choose a different booth number."`); the same number in a different event is fine. It is never silently reassigned. If omitted, the next free `E-NN` number is assigned.

Legacy request keys `booth_name` and `booth_bio` are still accepted as aliases of `brand_name` / `brand_description`.

New ticket codes have 8 random characters (`TKT-XXXXXXXX-SLR`); older, shorter ones keep working. Too many wrong codes answer `429` with `Retry-After` (see *Request limits*).

**Request Body:**
```json
{
  "uid_code": "TKT-DEMO-SLR",
  "booth_number": "E-04",
  "tenant_id": "optional-brand-uuid",
  "brand_name": "Only used if you have no brand yet",
  "brand_description": "Optional summary for a new brand"
}
```

**Response (`200 OK`):**
```json
{
  "event": { "...Event" },
  "role_type": "merchant",
  "participant": {
    "id": "part-uuid",
    "event_id": "event-uuid",
    "user_id": "user-uuid",
    "qr_code": "EV-9X4K2M",
    "actual_spent_idr": 0,
    "leaderboard_idr": 0,
    "created_at": "2025-05-01T10:00:00.000Z",
    "updated_at": "2025-05-01T10:00:00.000Z"
  },
  "tenant": { "...Tenant (brand) | null for buyer tickets" },
  "tenant_event": { "...TenantEvent (this event's booth) | null for buyer tickets" },
  "is_new_brand": false,
  "check_in_stamp": {
    "id": "stamp-uuid",
    "event_id": "event-uuid",
    "participant_id": "part-uuid",
    "tenant_event_id": null,
    "stamp_type": "checkin",
    "unlocked_at": "2025-05-01T10:00:00.000Z"
  },
  "ticket_uid": { "...TicketUid" },
  "user": { "...User" },
  "is_new_join": true
}
```

### `POST /api/tenants`
**Phase 11 (migration 007).** Create the caller's reusable, account-level Tenant brand once. No event, booth number or ticket code: booths are added per event with `link-booth` below, reusing this brand's menu (`tenant_items`) and QRIS. Grants the global `merchant` role (unlocking the Visitor / Tenant switcher) and sets `active_view_mode: "merchant"`.

**Request Body:**
```json
{
  "brand_name": "Tsukimi Doujin Circle",
  "description": "Artbooks and acrylic standees (optional)",
  "qris_payload": "000201010211...6304XXXX (optional; validated TLV + CRC-16)",
  "social_handle": "@tsukimi.circle (optional, max 120 chars)"
}
```

**Response (`201 Created`):**
```json
{
  "user": { "...User (roles includes 'merchant', active_view_mode: 'merchant')" },
  "tenant": { "...Tenant (qris_payload, social_handle)" }
}
```

Errors: `422` (name under 2 characters, invalid QRIS, handle too long), `409` (the caller already has a brand with this name, case-insensitive), `503` (`social_handle` sent before migration 007 is applied).

### `PATCH /api/tenants/:tenantId`
**Phase 22 (no migration).** Booth Setup on the Profile page: edit a brand without any event. Only the brand's owner: `403` for everybody else, organizers included, and `404` for an unknown brand. Body: the brand-level fields of `PATCH /api/booths/:tenantEventId` below, with the same validation; omitted fields stay unchanged. The booth number belongs to an event and is not accepted here. Returns `{ "tenant": { "...Tenant" } }`.

The rest of Booth Setup is addressed by brand too, so it works with zero events: the menu (`/api/tenants/:tenantId/items`), the fanmeet settings (`/api/tenants/:tenantId/supporters/settings`) and the photo packs (`/api/tenants/:tenantId/albums`, section 6c).

### `POST /api/events/:eventId/link-booth`
"Join as Booth": check the caller's existing Tenant brand into one event by claiming a Booth Event Ticket Code (`role_type: "merchant"`) with a Booth No. Pass `tenant_id` to pick one of several brands (defaults to the most recently updated). Same request body and booth-number `409 Conflict` as check-in (legacy `booth_name` / `bio` keys accepted and only used when the caller has no brand yet). An existing brand is **not** renamed here; use `PATCH /api/booths/:tenantEventId`.

Errors: `404` unknown code, `400` Visitor (attendee) code, `409` code claimed by another user, `409` booth number taken, `409` the brand already has a booth at this event (the extra code stays unclaimed). Re-sending the code you already claimed returns your existing booth.

**Response (`200 OK`):**
```json
{
  "user": { "...User (roles includes 'merchant', active_view_mode: 'merchant')" },
  "tenant": { "...Tenant" },
  "tenant_event": { "...TenantEvent" },
  "is_new_brand": true,
  "participant": { "...EventParticipant" },
  "check_in_stamp": { "...Stamp" },
  "ticket_uid": { "...TicketUid" }
}
```

### `GET /api/events/:eventId`
Event detail for one event: its booths, their brands and menus, and the caller's own pass / booth.

**Response (`200 OK`):**
```json
{
  "event": { "...Event" },
  "tenants": [ { "...Tenant (brands with a booth in this event)" } ],
  "tenant_events": [ { "...TenantEvent" } ],
  "tenant_items": [ { "...TenantItem (menus of those brands)" } ],
  "participants_count": 15,
  "my_participant": { "...EventParticipant | null" },
  "my_tenant": { "...Tenant | null" },
  "my_tenant_event": { "...TenantEvent | null" }
}
```

### `PATCH /api/booths/:tenantEventId`
Partial update of a booth and its brand (booth owner or organizer). Omitted fields are unchanged.

- Brand-level (shared by **every** event): `brand_name` (min 2; legacy alias `booth_name`), `description`, `default_stamp_image_url`, `qris_payload`, `social_handle` (`""` / `null` clears it; migration 007).
- Booth-level (this event only): `booth_number`, `stamp_image_url` (per-event artwork override; send `null` to clear it and fall back to the brand default).

`description` holds at most 500 characters. Images are uploads (`data:image/...`) or files of the app itself (`/...`); links to other sites answer `422`.

Returns `409 Conflict` if `booth_number` is already used by another booth in the same event (case-insensitive), or if the owner already has another brand with that `brand_name`.

**Request Body:**
```json
{
  "brand_name": "KitsuneInk Studio",
  "description": "Original prints and acrylic standees.",
  "default_stamp_image_url": "data:image/png;base64,...",
  "booth_number": "A-12",
  "stamp_image_url": null
}
```

**Response (`200 OK`):**
```json
{
  "tenant": { "...Tenant" },
  "tenant_event": { "...TenantEvent" }
}
```

### Top Supporters (Phase 17a)
Visitors ranked by plain Rupiah spent at a booth: completed sales only, no multipliers, ties to the earliest first purchase. `scope` is `event` (this booth, default) or `all_time` (every booth of the same brand, at any event). Visitors with `anonymous_leaderboard = true` appear as `"Anonymous Supporter #<rank>"` without an avatar on both boards. Endpoints return `503` naming migration 014 until it is applied.

#### `GET /api/booths/:tenantEventId/supporters?scope=event|all_time`
Booth owner or organizer. `settings` is described under the next endpoint.

```json
{
  "booth_id": "booth-uuid",
  "event_id": "event-uuid",
  "scope": "event",
  "visibility": "top10",
  "settings": { "...FanmeetSettings" },
  "supporters": [
    {
      "rank": 1,
      "user_id": "user-uuid",
      "display_name": "SoraAoi",
      "avatar_url": null,
      "is_anonymous": false,
      "total_spend_idr": 320000,
      "transaction_count": 1,
      "items_count": 3,
      "last_visit_at": "2025-05-17T11:00:00.000Z",
      "tier": "Super Fan",
      "perk_claimed": false,
      "perk_note": null
    }
  ]
}
```

#### `PATCH /api/booths/:tenantEventId/supporters/settings`
Booth owner or organizer. Stored on the brand, so it applies to all its events. Omitted fields stay unchanged; unknown fields are `422`.

```json
{
  "supporter_board_visibility": "top10",
  "fanmeet_goal": { "target_idr": 3000000, "label": "Special Group Pose Session" },
  "supporter_tiers": [ { "name": "Fan", "min_spend_idr": 50000 }, { "name": "VIP", "min_spend_idr": 350000 } ]
}
```

- `supporter_board_visibility`: `private` (default), `top3`, `top10` or `top20`.
- `fanmeet_goal`: target above 0, label up to 60 characters; `null` removes it.
- `supporter_tiers`: 1 to 5 tiers, different names up to 24 characters, strictly ascending positive integers; `null` goes back to the defaults (Fan 50.000, Super Fan 150.000, VIP 350.000, Top Oshi 750.000).

Returns the saved settings: the same three fields plus `uses_default_tiers`. The goal, the tiers and `top20` answer `503` until migration 017 is applied.

#### `GET` / `PATCH /api/tenants/:tenantId/supporters/settings`
**Phase 22.** The same settings and the same body, addressed by brand: no booth or event needed. Only the brand's owner (`403` otherwise).

#### `PATCH /api/booths/:tenantEventId/supporters/:buyerUserId/perk?scope=event|all_time`
Booth owner or organizer. Body: `{ "perk_claimed": true, "perk_note": "Signed cheki" }`; at least one field, omitted fields stay unchanged, `null` / `""` clears the note (max 140 characters). Each scope keeps its own perk. Returns `{ user_id, scope, perk_claimed, perk_note, claimed_at }`, or `404` when the visitor is not on that board.

#### `GET /api/booths/:tenantEventId/supporters/public`
Any signed-in user. This event's top 3 / 10 / 20, or an empty list when `private`. Never contains user ids, items or menu data.

```json
{
  "visibility": "top3",
  "supporters": [
    { "rank": 1, "display_name": "SoraAoi", "avatar_url": null, "total_spend_idr": 320000, "is_current_user": false }
  ]
}
```

### Booth fanmeet page (Phase 19, migration 017)

#### `GET /api/events/:eventId/booths/:boothId/fanmeet?scope=event|all_time`
Public: no sign-in, no ticket. Used by the app's `/events/:eventId/booths/:boothId/fanmeet` page.

```json
{
  "event_id": "event-uuid",
  "event_name": "Comic Frontier 20",
  "event_status": "active",
  "booth_id": "booth-uuid",
  "booth_number": "A-01",
  "brand_name": "Kitsune Ink Studio",
  "image_url": null,
  "scope": "event",
  "visibility": "top10",
  "board_size": 10,
  "supporter_count": 42,
  "goal": { "label": "Special Group Pose Session", "target_idr": 3000000, "raised_idr": 1850000 },
  "tiers": [ { "name": "Fan", "min_spend_idr": 50000 } ],
  "supporters": [
    { "rank": 1, "display_name": "Anonymous Supporter #1", "avatar_url": null, "is_anonymous": true, "total_spend_idr": 320000, "tier": "Super Fan" }
  ]
}
```

- While `private`: `board_size` 0, `supporter_count` and `goal` `null`, `tiers` and `supporters` empty.
- `raised_idr` is the confirmed spend of all supporters in this scope. An unclaimed walk-up sale counts once it is claimed.
- Never contains user ids, emails, pass codes, menu items, prices or stock.
- Sends an `ETag`; `If-None-Match` answers an empty `304` while nothing on the page changed.
- `404` for an unknown booth, a booth of another event or a draft event; `503` until migration 017 is applied.

#### `GET /api/events/:eventId/booths/:boothId/fanmeet/me?scope=event|all_time`
The signed-in user's own standing.

```json
{
  "scope": "event",
  "visibility": "top10",
  "board_size": 10,
  "rank": 6,
  "total_spend_idr": 155000,
  "tier": "Super Fan",
  "gap_to_next_rank_idr": 45000,
  "gap_to_board_idr": 0
}
```

Ties go to the earliest first purchase, so a gap is the difference, plus Rp 1 for whoever would lose the tie. `rank` and `gap_to_next_rank_idr` are `null` without a purchase, `gap_to_next_rank_idr` also for #1. `gap_to_board_idr` is the extra spend to reach the public Top N. Everything is `null` while the board is private.

### `GET /api/booths/:tenantEventId/analytics`
Booth analytics (booth owner or organizer).

**Response (`200 OK`):**
```json
{
  "tenant": { "...Tenant" },
  "tenant_event": { "...TenantEvent" },
  "total_sales_idr": 1250000,
  "completed_transactions_count": 14,
  "voided_transactions_count": 1,
  "total_buyers": 9,
  "unique_stamps_count": 8,
  "recent_transactions": [ { "...Transaction (with items)" } ]
}
```

### `POST /api/tenants/:tenantId/items`
Add an item to the brand's global menu (brand owner or organizer). It appears at every event booth of the brand.

**Request Body:**
```json
{
  "item_name": "Holo Sticker Pack",
  "price_idr": 25000,
  "sort_order": 4,
  "is_active": true,
  "item_type": "physical",
  "digital_album_id": null
}
```
`item_type` (Phase 17b) is `physical` (default), `digital` or `bundle`. The last two need the `digital_album_id` of a photo pack of the same brand (`422` otherwise); selling them unlocks that pack for the buyer.

**Response (`201 Created`):**
```json
{
  "item": { "...TenantItem" }
}
```

### `PATCH /api/tenants/:tenantId/items/:itemId`
Partially update a menu item (`item_name`, `price_idr`, `is_active`, `sort_order`, `item_type`, `digital_album_id`). Switching back to `physical` detaches the photo pack. Past receipts keep their snapshot name and price. An item with `is_active: false` cannot be sold (`409` at checkout).

**Response (`200 OK`):**
```json
{
  "item": { "...TenantItem" }
}
```

### `DELETE /api/tenants/:tenantId/items/:itemId`
Delete a menu item. Existing receipt lines keep their snapshot; their `tenant_item_id` becomes `null`.

**Response (`200 OK`):**
```json
{
  "ok": true,
  "id": "item-uuid"
}
```

---

## 4. POS Checkout & Reversal (Dual-IDR Ledger)

### `POST /api/pos/checkout`
Record a sale at a booth. The transaction and its `transaction_items` are inserted **atomically** in one DB transaction. The cashier cart (keranjang) lives in client state; the client sends it as `items`.

Rules:
- **`Idempotency-Key` header (Phase 9, optional, recommended):** a UUID per checkout attempt, reused on retries of the same sale. It is checked and stored in the **same DB transaction** as the order. Same key + same body replays the stored status and JSON (header `Idempotent-Replayed: true`, no second order or stamp); same key + different body is `409`; a failed request stores nothing, so it can be retried with the same key. Keys are per user and expire after 24 hours. Invalid keys (not 1–255 visible ASCII chars) are `400`.
- **`buyer_qr_code`** is an Event Pass (`EV-...`) or a User QR (`RP-...`, Phase 19); `null` is a walk-up sale. At an `open` event the first sale by User QR creates the pass in the same transaction. At a `ticket_required` event a visitor who has not checked in is `403`. An unknown code is `404`.
- `client_tx_id` is still an idempotency key too: replaying it (e.g. offline-queue sync) returns the original transaction and items unchanged. Reusing it at a different booth is `409`.
- **Server-side pricing (Phase 9):** lines with a `tenant_item_id` are priced from the booth brand's current menu (`tenant_items.price_idr` / `item_name`); client-sent `unit_price_idr`, `item_name` and `actual_amount_idr` are ignored for them. Ad-hoc lines (`tenant_item_id: null`) keep the typed amount. The order total is always the server-computed sum. Catalog items from another brand (or unknown ids) are `422`; a total of zero is `422`.
- `items` omitted / `null` / `[]` stores a single `"Custom Amount"` line for `actual_amount_idr`.
- A visitor can hold at most one booth stamp per booth (unique index + `ON CONFLICT DO NOTHING`), even under concurrent checkouts.
- Minimum stamp spend, cooldown, cold-booth and hidden-bounty rules are unchanged. The 60-minute streak is gone (Phase 20). `leaderboard_amount_idr`, `multiplier_applied` and `hidden_bounty_bonus_idr` record Gold Boosts and Hidden Bounties for the ledger; they do not affect the leaderboard, which adds up `actual_amount_idr`.
- Legacy keys `tenant_id` (booth id) and `item_summary` (`item_id` → `tenant_item_id`) are still accepted, so pre-Phase-1 offline queues replay correctly.

**Request Body:**
```json
{
  "client_tx_id": "pos-1f0e6c6c-...",
  "event_id": "event-uuid",
  "tenant_event_id": "booth-uuid",
  "buyer_qr_code": "EV-9X4K2M",
  "actual_amount_idr": 55000,
  "items": [
    { "tenant_item_id": "item-uuid", "item_name": "Holo Sticker Pack", "unit_price_idr": 25000, "quantity": 2 },
    { "tenant_item_id": null, "item_name": "Custom Amount", "unit_price_idr": 5000, "quantity": 1 }
  ]
}
```

**Response (`200 OK`):**
```json
{
  "transaction": {
    "id": "tx-uuid",
    "client_tx_id": "pos-1f0e6c6c-...",
    "event_id": "event-uuid",
    "participant_id": "part-uuid",
    "tenant_event_id": "booth-uuid",
    "actual_amount_idr": 55000,
    "leaderboard_amount_idr": 68750,
    "multiplier_applied": 1.25,
    "hit_hidden_bounty": false,
    "hidden_bounty_bonus_idr": 0,
    "status": "completed",
    "is_flagged": false,
    "flag_reason": null,
    "items": [
      {
        "id": "line-uuid-1",
        "transaction_id": "tx-uuid",
        "tenant_item_id": "item-uuid",
        "item_name_snapshot": "Holo Sticker Pack",
        "unit_price_idr": 25000,
        "quantity": 2,
        "subtotal_idr": 50000,
        "created_at": "2025-05-17T11:00:00.000Z"
      },
      {
        "id": "line-uuid-2",
        "transaction_id": "tx-uuid",
        "tenant_item_id": null,
        "item_name_snapshot": "Custom Amount",
        "unit_price_idr": 5000,
        "quantity": 1,
        "subtotal_idr": 5000,
        "created_at": "2025-05-17T11:00:00.000001Z"
      }
    ],
    "voided_at": null,
    "voided_by_user_id": null,
    "created_at": "2025-05-17T11:00:00.000Z"
  },
  "participant": { "...EventParticipant (updated totals)" },
  "tenant_event": { "...TenantEvent (updated sales & stamp count, recomputed total_buyers)" },
  "unlocked_stamp": { "...Stamp (tenant_event_id set) | null" },
  "hidden_bounty_triggered": false,
  "hidden_bounty_bonus_idr": 0,
  "unlocked_albums": [ { "album_id": "album-uuid", "title": "Twilight Shrine: Fox Spirit" } ]
}
```
`unlocked_albums` (Phase 17b) lists the photo packs this sale put into the visitor's My Collection. A walk-up sale unlocks nothing until its Claim QR is claimed; the claim response carries the same field. Each receipt line has the `digital_album_id` it sold (`null` for plain merch).

**Claiming a walk-up receipt** (`POST /api/orders/claim`): at an `open` event the claim also creates the pass, and the response has `"joined_event": true`. At a `ticket_required` event it is `428` until the visitor checks in; the token is not used up.

### `POST /api/pos/reverse`
Void a transaction (Organizer PIN required for booth owners). Only `transactions.status` changes; the receipt `items` are kept unchanged for the audit trail. Photo packs unlocked by the sale are revoked at once (Phase 17b), unless another completed sale of the same visitor still covers them.

The PIN is compared in constant time. After **5 wrong PINs in a minute or 20 in an hour** a user gets `429` (`VOID_PIN_LOCKED: Too many incorrect Void PIN attempts. Try again in N seconds.` or `N minutes`, plus `Retry-After`). The count is shared by all API workers. A wrong PIN is `403 INVALID_VOID_PIN: Invalid Organizer Admin PIN.`

**Request Body:**
```json
{
  "transaction_id": "tx-uuid",
  "admin_void_pin": "123456"
}
```

**Response (`200 OK`):**
```json
{
  "transaction": { "...Transaction (status: 'voided', items unchanged)" },
  "participant": { "...EventParticipant (deducted totals)" },
  "tenant_event": { "...TenantEvent (deducted sales & stamp count, recomputed total_buyers)" },
  "reversed_stamp_id": "stamp-uuid-or-null",
  "deduct_actual_idr": 50000,
  "deduct_leaderboard_idr": 62500
}
```

---

## 5. Meetups & Announcements

### `GET /api/events/:eventId/meetups`
Fetch organizer announcements and verified attendee meetup posts for an event. Callers who have not checked in only get the announcements.

**Response (`200 OK`):**
```json
{
  "event_id": "event-uuid",
  "messages": [ { "...EventChatMessage" } ]
}
```

### `POST /api/events/:eventId/meetups`
Publish either a structured cosplay/meetup request (`looking_for`) or an official organizer announcement (`admin_announcement`). A request needs a check-in at that event (`403`).

**Request Body (Meetup Request):**
```json
{
  "message_type": "looking_for",
  "target_character": "Gojo Satoru",
  "target_location": "Main Stage",
  "target_activity": "Photoshoot",
  "sender_role": "buyer"
}
```

**Request Body (Organizer Announcement):**
```json
{
  "message_type": "admin_announcement",
  "announcement_text": "Stage cosplay parade starts in 15 minutes!",
  "is_pinned": true,
  "sender_role": "organizer"
}
```

**Response (`201 Created` / `200 OK`):**
```json
{
  "message": { "...EventChatMessage" }
}
```

### `POST /api/meetups/:id/interest`
Toggle the authenticated user's `"I'm Interested"` / `"Interested ✓"` status on a meetup post or announcement.

**Request Body:**
```json
{}
```

**Response (`200 OK`):**
```json
{
  "message": { "...EventChatMessage (updated interested_user_ids)" },
  "interested": true
}
```

---

## 6. Organizer Command Center Endpoints

### `POST /api/organizer/events`
Create a new draft convention event.

**Request Body:**
```json
{
  "name": "Comifuro Winter",
  "description": "Live Dual-IDR POS & Stamp Rally event.",
  "min_stamp_spend_idr": 20000,
  "admin_void_pin": "123456",
  "meetup_locations": ["Main Stage", "West Atrium", "Food Court"],
  "start_date": "2026-11-14",
  "end_date": "2026-11-15",
  "event_time": "10:00 – 18:00 WIB",
  "venue_location": "ICE BSD City, Hall 5–7"
}
```
`check_in_mode` is optional: `open` (default) or `ticket_required`, see *Entry mode* in section 3. `PATCH /api/organizer/events/:eventId` changes it at any time.

`meetup_locations` is optional (defaults listed under *Shared Model Fields*). When provided it is validated like the PATCH below.

**Schedule & venue (migration 008), all optional:** `start_date` / `end_date` are ISO dates (`YYYY-MM-DD`); `end_date` is only for multi-day events, needs a `start_date` on or before it, and is stored as `null` when equal to it. `event_time` (max 60 chars) and `venue_location` (max 160 chars) are free text, whitespace-collapsed; blank means "not set". Violations return `422`. Every `Event` response carries the four fields (`null` when unset). Sending them before migration 008 is applied returns `503`.

**Removed in Phase 20:** `stamp_bonus_points`, `spend_point_step` and `max_pointable_spend_per_booth`. The columns stay in the database, unused; older clients that still send them are not refused, the values are ignored.

**Response (`201 Created` / `200 OK`):**
```json
{
  "event": { "...Event" }
}
```

### `PATCH /api/organizer/events/:eventId`
Partially update an event's configuration. Organizer only (`403` for everybody else). Supports the *Edit Event* fields below, `check_in_mode`, `meetup_locations` and the schedule fields `start_date`, `end_date`, `event_time`, `venue_location` (written only when sent; `null` / `""` clears; the date range is checked against the stored values).

**Request Body:**
```json
{
  "meetup_locations": ["Main Stage", "Photo Zone A", "Gaming Arena"]
}
```

Rules:
- Omitted (or `null`) fields are left unchanged; `{}` is a no-op that returns the current event. Lists are **never** reset to defaults implicitly.
- **Edit Event (Phase 24):**

  | Field | Also accepted as | Rules |
  | --- | --- | --- |
  | `name` | `title` | 2 to 120 characters, trimmed |
  | `description` | | up to 5000 characters |
  | `venue_location` | `venue` | up to 160 characters |
  | `min_stamp_spend_idr` | `min_spend_idr` | whole Rupiah, 0 or more |
  | `admin_void_pin` | `global_void_pin` | 4 to 6 digits. Blank or `null` keeps the current PIN; a new one replaces it at once |

  A value outside these rules answers `422` and changes nothing.
- A new `min_stamp_spend_idr` counts **from then on**. Stamps and sales are never touched. When a sale is voided or its claim is taken back, a stamp earned under an older, lower minimum is judged by the amount that earned it.
- `Event.has_void_pin` tells an organizer whether a PIN is set. Only organizers get `admin_void_pin` itself; for everybody else it is blank and `has_void_pin` is `false`. PINs are encrypted in the database; the API sends and accepts the plain digits. A PIN saved with a master key the server no longer has reads as not set, and a void with a PIN then answers `503` `VOID_PIN_UNREADABLE` until a new one is set. Without a master key, creating an event or changing its PIN answers `503` `VOID_PIN_KEY_MISSING`.
- `meetup_locations`, when provided: each entry is trimmed; blank entries are rejected; case-insensitive duplicates are removed (first occurrence wins, order preserved); at least one location is required. Violations return `422` with a human-readable `error`.

**Response (`200 OK`):**
```json
{
  "event": { "...Event (updated meetup_locations)" }
}
```

### Event banner (Phase 26, migration 022)
Every event in a list or detail response, `GET /api/events/public` included, has `banner_url`: a path on the API such as `/api/events/<eventId>/banner/<file>.webp`, or `null` when the drawn artwork is shown.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/events/{event_id}/banner` | organizer | `multipart/form-data` with one `file`. Replaces an earlier banner and deletes its file |
| `DELETE` | `/api/events/{event_id}/banner` | organizer | Back to the drawn artwork; fine without a banner too |
| `GET` | `/api/events/{event_id}/banner/{file}` | everybody | `image/webp`, `Cache-Control: public, max-age=31536000, immutable` |

`POST` and `DELETE` answer `{ "event": { "...Event" } }`. JPG, PNG and WebP up to 8 MB; the bytes decide, not the name or type sent. The API turns the image upright, strips its metadata, fits it into 1600×1200 without cropping and stores WebP. Each upload gets a new address, so an address never changes its picture.

Errors: `400` not a readable JPG / PNG / WebP, or over 50 megapixels; `401` signed out; `403` not an organizer (`CASHIER_MODE_LOCKED` on a locked device); `404` unknown event or replaced banner; `413` over 8 MB; `503` migration 022 has not run; `507` storage full.

`GET /api/events/public` may be cached for up to 60 seconds, so the landing page can show an earlier banner for that long.

### `PATCH /api/organizer/events/:eventId/status`
Transition an event between `active` and `archived`. Starting an event may return an initial pinned welcome announcement.

**Request Body:**
```json
{
  "status": "active"
}
```

**Response (`200 OK`):**
```json
{
  "event": { "...Event" },
  "welcome_announcement": { "...EventChatMessage | null" }
}
```

### `POST /api/organizer/events/:eventId/tickets`
Generate a batch of unique Event Ticket Codes or bulk-import parsed CSV codes.

**Request Body (Generate):**
```json
{
  "mode": "generate",
  "role_type": "buyer",
  "count": 10
}
```

**Request Body (Bulk Import):**
```json
{
  "mode": "import",
  "tickets": [
    { "uid_code": "TKT-CF20-BYR", "role_type": "buyer" },
    { "uid_code": "TKT-CF20-SLR", "role_type": "merchant" }
  ]
}
```

**Response (`201 Created` / `200 OK`):**
```json
{
  "tickets": [ { "...TicketUid" } ]
}
```

### `GET /api/organizer/events/:eventId/floor-traffic`
Every booth registered at the event, quietest first, for the Floor Traffic Radar. Only completed sales count, so a booth with no sales, or only voided ones, is listed with zeros. `booths` is empty only when no booth is registered.

**Response (`200 OK`):**
```json
{
  "event_id": "event-uuid",
  "booths": [
    {
      "tenant_event_id": "booth-uuid-1",
      "tenant_id": "brand-uuid-1",
      "booth_number": "B-01",
      "brand_name": "RetaLOL",
      "is_organizer_booth": false,
      "order_count": 0,
      "unique_buyers": 0,
      "total_revenue_idr": 0,
      "last_sale_at": null
    }
  ]
}
```
Booths with `is_organizer_booth: true` cannot get a Cold-Booth Bounty.

### Bounties are off by default (Phase 24)
Without `ENABLE_BOUNTIES=true` the four bounty endpoints below answer an organizer `404` with `code: "BOUNTIES_DISABLED"` (`401` / `403` for everybody else, as before). Every `TenantEvent` then reads as having no bounty, and no sale earns bounty credit. The stored columns are kept as they are. The frontend hides its bounty screens unless it is built with `VITE_ENABLE_BOUNTIES=true`.

### `POST /api/organizer/events/:eventId/cold-bounty`
Activate a timed Gold Cold-Booth Bounty boost on up to 3 low-traffic booths and broadcast a pinned announcement (booths are named by brand). Legacy key `tenant_ids` is accepted as an alias.

**Request Body:**
```json
{
  "tenant_event_ids": ["booth-uuid-1", "booth-uuid-2"],
  "multiplier": 1.25,
  "duration_minutes": 30
}
```

**Response (`200 OK`):**
```json
{
  "tenant_events": [ { "...TenantEvent" } ],
  "announcement": { "...EventChatMessage | null" }
}
```

### `DELETE /api/organizer/events/:eventId/cold-bounty/:tenantEventId`
Stop an active Cold-Booth Bounty on a specific booth.

**Response (`200 OK`):**
```json
{
  "tenant_event": { "...TenantEvent" }
}
```

### `PATCH /api/organizer/booths/:tenantEventId/hidden-bounty`
Enable or disable Hourly Hidden Bounty status on a single booth.

**Request Body:**
```json
{
  "is_hidden_bounty": true
}
```

**Response (`200 OK`):**
```json
{
  "tenant_event": { "...TenantEvent" }
}
```

### `POST /api/organizer/events/:eventId/hidden-bounty/rotate`
Randomly rotate secret Hourly Hidden Bounty status across 3–5 booths in an event.

**Request Body:**
```json
{
  "count": 4
}
```

**Response (`200 OK`):**
```json
{
  "tenant_events": [ { "...TenantEvent" } ]
}
```

### `POST /api/organizer/transactions/:transactionId/dismiss-flag`
Dismiss an anti-fraud anomaly flag after organizer review.

**Request Body:**
```json
{}
```

**Response (`200 OK`):**
```json
{
  "transaction": { "...Transaction (is_flagged: false)" }
}
```

### `GET /api/organizer/ledger`
Master Dual-IDR Ledger for `/admin`, newest first, keyset-paginated (Phase 9).

Query: `event_id` (optional), `status` = `all` | `completed` | `voided` | `flagged` (default `all`), `q` (visitor, QR, booth number, brand or event name; max 80 chars), `limit` (1–100, default 25), `cursor` (the previous page's `next_cursor`). An invalid cursor is `400`.

**Response (`200 OK`):**
```json
{
  "entries": [
    {
      "transaction": { "...Transaction (with items)" },
      "event_name": "Comifuro Demo",
      "booth_number": "A-01",
      "brand_name": "Kitsune Ink Studio",
      "visitor_username": "RizkyPratama",
      "visitor_qr": "EV-9X4K2M"
    }
  ],
  "total_count": 42,
  "has_more": true,
  "next_cursor": "eyJ0IjoiMjAyNi0xMi0wMlQwOTo...",
  "limit": 25
}
```

---

## 6b. External Ticket Holder Verification (Phase 12)

Off by default per event. When enabled, the server performs a **fresh** upstream lookup on every POS pass scan, POS checkout with a visitor (unless the same pass had an allowed scan in the last 10 minutes), Claim Receipt and external-ticket check-in. Lookups are never cached; raw ticket codes and secrets are never logged or returned (codes appear masked, e.g. `***-0001`).

Blocked passes: `403` with a message starting `Ticket not verified: ` (`UNPAID`, `INACTIVE`, `NOT_FOUND`, `PASS_MISMATCH`). Provider down or rate-limited under the `strict` policy: `503` with `Retry-After`; a Claim QR is **not** consumed, so the visitor can retry.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/events/{event_id}/ticketing` | public | `{ event_id, enabled, provider_type, provider_label }` |
| `GET` | `/api/events/{event_id}/participants/lookup?code=EV-XXXXXX` or `RP-...` | booth owner at the event, organizer | `{ participant, username, joins_on_sale, ticket_verification }`; `participant` is `null` with `joins_on_sale: true` for a User QR whose owner has not joined this `open` event yet (`403` at a `ticket_required` one); always `200` for a known pass, `ticket_verification.allowed=false` when blocked (null when the event does not verify) |
| `GET` | `/api/events/{event_id}/participants/search?q=` | booth owner at the event, organizer | `{ results: [{ participant, username }] }`, at most 10. Under 3 characters the list is empty, unless `q` is a whole `EV-` / `RP-` code. For booths, `qr_code` is blank and anonymous visitors are not found by name |
| `GET` | `/api/admin/events/{event_id}/ticketing-config` | organizer | masked: `has_api_key`, `api_key_hint` (`••••xxxx`), `has_signing_secret`, never plaintext |
| `PUT` | `/api/admin/events/{event_id}/ticketing-config` | organizer | SSRF-checked URL; new `api_key` / `signing_secret` are encrypted (write-only); `clear_api_key` / `clear_signing_secret` remove them. Changing `endpoint_url` needs the secrets again (`422`). `secret_env_key` only works for KYUUCON's host and those in `TICKETING_ENV_KEY_HOSTS` |
| `POST` | `/api/admin/events/{event_id}/ticketing-config/test` | organizer | `{ ticket_code, config? }` → `valid`, `status`, holder/pass preview, `http_status`, `latency_ms`, `upstream_request_id`, quota headers |
| `GET` | `/api/admin/events/{event_id}/ticketing-config/logs` | organizer | latest 20 masked verification logs |

`POST /api/events/{event_id}/check-in` also accepts an external ticket code on verified events (one code per pass: `409` if another visitor linked it). `CheckInResponse` and `ClaimOrderResponse` carry an optional `ticket_verification`.

---

## 6c. Digital Photo Packs & My Collection (Phase 17b)

A photo pack (album) belongs to the brand and is sold through a `digital` or `bundle` menu item. Packs, photo counts and previews are **never** part of `GET /api/events` or any other public or visitor endpoint. All photo links are signed and expire after `SIGNED_URL_TTL_SECONDS` (5 minutes); with `STORAGE_BACKEND=r2` they point straight at Cloudflare R2, with `local` at `/api/storage/local/...`. Endpoints return `503` naming migration 015 until it is applied.

Sellers manage packs by brand, with or without an event. `/api/booths/{booth_id}/albums/...` is the same API addressed by one of the brand's booths; it stays for older clients.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/tenants/{tenant_id}/albums` | brand owner | `{ usage, albums }` |
| `POST` | `/api/tenants/{tenant_id}/albums` | brand owner | `{ title, description? }` → `201 { usage, album, photos }` |
| `GET` / `PATCH` / `DELETE` | `/api/tenants/{tenant_id}/albums/{album_id}` | brand owner | `PATCH`: `title`, `description`, `cover_photo_id`. `DELETE` is `409` while a menu item sells the pack, a buyer owns it or a walk-up sale of it can still be claimed |
| `POST` | `/api/tenants/{tenant_id}/albums/{album_id}/photos` | brand owner | Reserves space and returns two upload links, see below |
| `POST` | `/api/tenants/{tenant_id}/albums/{album_id}/photos/{photo_id}/complete` | brand owner | Checks that both files arrived; only then does the photo show up |
| `PUT` | `/api/tenants/{tenant_id}/albums/{album_id}/photos/order` | brand owner | `{ photo_ids }`, every photo of the album once |
| `DELETE` | `/api/tenants/{tenant_id}/albums/{album_id}/photos/{photo_id}` | brand owner | Frees the quota and removes both files |
| `GET` | `/api/collection/albums` | signed in | `{ packs }`: the caller's active packs from every event |
| `GET` | `/api/collection/albums/{album_id}` | pack owner, booth owner | `{ pack, photos }` with preview links |
| `GET` | `/api/collection/photos/{photo_id}/preview-url` | pack owner, booth owner | `{ url, filename, expires_at }` |
| `GET` | `/api/collection/photos/{photo_id}/download-url` | pack owner, booth owner | Same shape; the untouched master file as an attachment |
| `GET` | `/api/organizer/storage` | organizer | `{ used_bytes, max_bytes, default_quota_mb, event_banner_count, event_banner_bytes, brands }`; `used_bytes` includes the banners |
| `PATCH` | `/api/organizer/storage/brands/{tenant_id}` | organizer | `{ storage_quota_mb }`; `null` goes back to `DEFAULT_BOOTH_QUOTA_MB` |

`/api/collection` answers `403` alike for a pack that is unknown, unpaid or revoked. Organizers have no access to photos. A photo in a pack that somebody bought, or can still claim, cannot be deleted (`409`).

**Uploading a photo.** The browser makes the WebP preview (max 1600 px) and sends the exact sizes first:
```json
{
  "filename": "DSC_0418.jpg",
  "mime_type": "image/jpeg",
  "master_size_bytes": 28311552,
  "preview_size_bytes": 198240,
  "width": 6000,
  "height": 4000
}
```
**Response (`201 Created`):**
```json
{
  "photo_id": "photo-uuid",
  "master_upload": { "url": "https://...", "method": "PUT", "headers": { "Content-Type": "image/jpeg", "If-None-Match": "*" }, "expires_at": "..." },
  "preview_upload": { "url": "https://...", "method": "PUT", "headers": { "Content-Type": "image/webp", "If-None-Match": "*" }, "expires_at": "..." }
}
```
`PUT` both files with exactly those headers, then call `complete`. Each link stores one file, once: a second `PUT` answers `412` (the first one arrived), and `403` once the photo is confirmed or deleted. Limits: `422` not JPG / PNG / WebP, `413` over `MAX_PHOTO_UPLOAD_MB`, `409` album full (`MAX_PHOTOS_PER_ALBUM`) or booth quota full, `507` all booths together at `MAX_STORAGE_BYTES`.

---

## 6d. Request limits (Phase 18)

Over a limit the API answers `429` with `Retry-After` (seconds) and a message to show as it is. The numbers live in `backend/app/limits.py`.

| What | Per account | Per network address |
| --- | --- | --- |
| Failed sign-ins | 10 in 5 minutes from one address, 50 in 30 minutes from anywhere | 300 in 5 minutes |
| New accounts | - | 120 in 10 minutes |
| Verification codes sent | 1 in 60 seconds, 5 in 15 minutes and 20 in 24 hours per email address | 60 in 15 minutes |
| Wrong ticket codes | 10 in 10 minutes | 200 in 10 minutes |
| Wrong Void PINs | 5 in a minute, 20 in an hour | - |
| Wrong Cashier Mode PINs | 5 in a row, then 60 seconds; 20 in an hour per locked device | - |
| Wrong passwords when unlocking Cashier Mode | 8 in 10 minutes | - |
| Check-ins / receipt claims | 30 in 10 minutes / 30 in 5 minutes | - |
| Meetup posts | 10 in 10 minutes | - |
| Fanmeet page / own standing | 120 standings in a minute | 3000 pages in a minute |

Request bodies over 2 MB answer `413`, except an event banner (8 MB); photos go to the upload links above.

---

## 7. Live Updates (Server-Sent Events)

### `GET /api/events/:eventId/stream`
`text/event-stream` of lightweight notices for one event. Requires `Authorization: Bearer <token>`; the frontend reads it with `fetch()` streaming (not `EventSource`) so the token never appears in URLs or access logs. Responses carry `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`, and a `: keep-alive` comment every 15 seconds.

```
retry: 3000
: connected

id: 4f1c...
event: order.created
data: {"id":"4f1c...","type":"order.created","event_id":"event-uuid","at":"2026-12-02T09:00:00+00:00","transaction_id":"tx-uuid","tenant_event_id":"booth-uuid"}

: keep-alive
```

| `event` | extra fields | Sent after |
| --- | --- | --- |
| `order.created` | `transaction_id`, `tenant_event_id` | a new sale (not replays) |
| `order.voided` | `transaction_id`, `tenant_event_id` | a void |
| `bounty.triggered` | `transaction_id`, `tenant_event_id` | a sale that hit a hidden bounty |
| `bounty.updated` | `tenant_event_ids` | organizer cold/hidden bounty changes |
| `meetup.created` | `message_id`, `message_type` | a meetup post or announcement |
| `meetup.closed` | `message_id` | a meetup closed early |
| `meetup.updated` | `message_id` | interest toggled |

Payloads carry ids only (no amounts or names); clients refetch through the normal privacy-aware endpoints. Notices are broadcast only after the write commits. The hub is in-process: run a single API worker, or put a shared broker behind it before scaling out.

One account may hold 10 open streams (`429` after that). A stream ends within a minute after its session does.
