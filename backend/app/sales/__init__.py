"""Tenant & Sales domain: brands, booths, menu and stock, POS sales and voids,
walk-up Claim Receipts, QRIS, supporter boards and the organizer's Master Ledger.

    rules.py          Dual-IDR ledger rules (pure functions, no database)
    scoring.py        event leaderboard points (pure functions, no database);
                      services/standings_service.py stores them
    checkout.py       one POS sale: replay, walk-up or visitor
    void.py           void a sale with the Organizer Admin PIN
    claims.py         bind / revoke a walk-up sale's Claim Receipt
    sales_repo.py     SQL shared by those flows (stamps, running totals)
    booths_repo.py    booth and brand lookups used by every domain
    line_items.py     server-side keranjang pricing and receipt lines
    stock.py          per-item stock (Phase 13)
    walkup.py         claim tokens and walk-up wording
    qris.py           QRIS payload parsing and dynamic amounts
    void_pin.py       PIN comparison and the wrong-PIN lockout
    ledger_page.py    Master Ledger paging and search
    supporters.py     Top Supporters boards and thank-you perks (Phase 17a);
                      the public fanmeet page is services/fanmeet_service.py
    access.py         booth / brand ownership checks
    routes/           thin HTTP layer; router.py mounts them all
"""
