"""Domain A: Identity & Access.

Who the caller is (sign-in, sessions), what they may do (roles) and their
account (display name, password, photo, leaderboard privacy).

    roles.py          role model: global and per-event role assignments
    passwords.py      hashing, verification and the new-password rules
    display_names.py  display-name rules (format, reserved names, "taken")
    privacy.py        leaderboard anonymity (used by the leaderboards)
    tokens.py         session JWTs: issue, verify, sign out, end other sessions
    dependencies.py   FastAPI guards: get_current_user, require_booth, ...
    cashier.py        Cashier Mode: a device locked to one booth (Phase 25)
    users_repo.py     every SQL statement on public.users for this domain
    router.py         the /api/auth router, assembled from routes/
    routes/           session, Cashier Mode, profile, KYUUCON SSO and its dev-only mock screen
    kyuucon/          "Continue with KYUUCON" OAuth/OIDC client (+ dev mock)

Other domains import guards from `dependencies` and role checks from `roles`;
nothing outside this package writes to public.users' identity columns.
"""
