"""Digital photo packs (Phase 17b): albums a booth sells and buyers keep.

    storage.py        StorageProvider: local disk (dev) or Cloudflare R2, both
                      behind the same short-lived signed URLs
    quota.py          upload limits: per photo, per album, per booth, global
    albums.py         SQL for albums and photos, and the album owner check
    uploads.py        reserve space -> browser uploads -> confirm; deletions
    entitlements.py   unlock on sale / claim, revoke on void, who may view
    routes/           thin HTTP layer; router.py mounts them all

The database keeps object keys and sizes only. File bytes travel between the
browser and the storage backend.
"""
