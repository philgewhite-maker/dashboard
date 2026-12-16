# Record store safety (server side)

Added Dec 2026, after a device with a part-empty copy deleted most records on
9 Dec and every other device followed. The client already holds back bulk
deletes (`js/sync/recordsync.js`, `MAX_DELETES_PER_RUN`); these are the
server-side guarantees, so no single device can wipe the store again.

## What `server/records.php` (version 2) does

- **History / soft delete.** Every accepted write first copies the row it
  replaces into the `history` table: user, collection, id, revision, data,
  when it was replaced, and a short hash of the device credential (never the
  credential). A delete therefore keeps the last data. The newest 20 versions
  per row are kept, and superseded versions go after 30 days, except the last
  live copy of a row that is deleted now, which is kept for good.
- **Bulk deletes refused.** If one device's deletes of one collection, in this
  batch plus its last 10 minutes, come to more than 5 rows **and** more than
  10% of that collection's live rows, those deletes are not applied. Each one
  gets `{ok:false, refused:true, error:"Refused: …"}`. Other writes in the
  same batch still go through.
- **Restore endpoints** (same `X-Sync-Secret` auth):
  - `GET ?action=history&coll=tasks&id=<id>`: the row now plus every kept version.
  - `GET ?action=deleted[&since=<ISO>][&coll=<coll>]`: deleted rows with their
    last live copy (encrypted, like every row). Defaults to the last 30 days.
  - `POST ?action=undelete` with `{coll, ids:[…]}`: puts each row back from its
    last live copy as a new revision. Every device pulls it back on its next
    sync.
- **Unchanged wire protocol.** A pull still shows a deleted row as
  `deleted:true` with no data. Older clients work as before.

## Nightly snapshot: `server/records-snapshot.php`

Copies `dashboard-store.sqlite` (with `VACUUM INTO`, consistent while devices
write) and `dashboard-data.json` into `dashboard-snapshots/`, one folder above
`public_html`, and keeps 14 days. It runs from cron only; a web request gets a
404.

Cron line (cPanel → Cron Jobs → Once Per Day). The log sits beside the
snapshots folder, because the folder doesn't exist before the first run:

```
/usr/local/bin/php /home/<cpanel-user>/public_html/records-snapshot.php >> /home/<cpanel-user>/dashboard-snapshots.log 2>&1
```

## Version 3 (16 Dec 2026, owner deploys)

- **History can't be flushed.** Beyond the newest 20 versions, the first
  version each device replaced each day is kept, and always the last live one.
- **`POST ?action=rollback {coll, to, apply, ids?}`** puts a collection back as
  it was at a time. Without `apply:true` it only reports. Nothing is deleted.
- **Bulk overwrites alert** (over 50 rows and over half a collection by one
  device in 10 minutes). They are never refused: switching encryption on sends
  every row. A null in place of a row counts as a delete.
- **A missing or empty store file is refused**, not recreated. The note
  `dashboard-store.sqlite.made` remembers there was one; delete it too to start
  afresh on purpose. `sync.php` does the same for the document, refuses a
  damaged one, and keeps hourly copies in `dashboard-data-history/`.
- **Deleted attachments and old-style connections** go to a `trash` folder
  (30 and 60 days). `files.php?action=undelete&id=` puts an attachment back.
- **The nightly snapshot** also covers connections, attachments, the device
  list and the logs, alerts when it fails or shrinks, keeps the old copies when
  it does, and has `--list` and `--restore` (only while the host is locked).
- **`home-agent/backup/`** keeps daily copies on the NAS, so losing the host
  doesn't lose the backups too. `backup.py --from-sqlite` turns a snapshot into
  the file Settings → Record store → Restore from a store backup takes.

## Tested

Local PHP 8.5 harness against a temporary database. It covers: 40 writes; an
edit kept in history; a small delete allowed; a deleted row pulled as
`deleted:true` with no data; the 10-minute window refusing a 4th–7th delete
from one device; another device's 4 deletes allowed; a 20-row bulk delete
refused while a normal write in the same batch applied; live rows intact; the
deleted list; undelete pulled back with data; stale revision still a
conflict; pruning keeping the last live copy of deleted rows. The snapshot ran
against a temporary folder, copied both files and removed an old snapshot.
