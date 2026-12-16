"""Keeps dated copies of the dashboard's data on this NAS, away from the web host.

Once a day it only READS from the web host (the document, the record store and
the connections) and writes one folder:

  /backups/daily/2026-01-31/
    store-backup.json   records + document, in exactly the shape the app takes in
                        Settings -> Record store -> Restore from a store backup
    connections.json    every connection
    counts.json         what it holds, and a checksum of each file

What is encrypted on the host stays encrypted here: this needs no sync key,
and a copy can only be opened on a device that has it.

It never prunes after a run that failed or that holds far less than the one
before, since the older copies are then the ones that matter; both send an
alert if Telegram is set. Attachments are NOT included: the host has no way to
list them. Keep those with the nightly host snapshot and an SFTP copy.

Run once by hand:   python backup.py --once
Check the newest:   python backup.py --check     (re-reads it and its checksums)
Make a restore file from a host snapshot (no network; works on a PC too):
  python backup.py --from-sqlite dashboard-store-2026-01-31.sqlite [dashboard-data-2026-01-31.json] out.json

Stdlib only.
"""
import hashlib
import json
import os
import sqlite3
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

SYNC_URL = os.environ.get("DASHBOARD_SYNC_URL", "").strip()
SECRET = os.environ.get("DASHBOARD_SECRET", "").strip()
OUT = os.environ.get("BACKUP_DIR", "/backups")
KEEP_DAYS = int(os.environ.get("BACKUP_KEEP_DAYS", "45"))
KEEP_MONTHS = int(os.environ.get("BACKUP_KEEP_MONTHS", "24"))
HOUR = int(os.environ.get("BACKUP_HOUR", "4"))
SHRINK_SHARE = 0.80
PAGE = 1000


def log(message):
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}", flush=True)


def get(url):
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"X-Sync-Secret": SECRET, "User-Agent": "dashboard-backup"})
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code < 500 or attempt == 2:
                detail = e.read(300).decode("utf-8", "replace")
                raise RuntimeError(f"{urllib.parse.urlsplit(url).path}: HTTP {e.code} {detail}") from None
        except (urllib.error.URLError, OSError, ValueError) as e:
            if attempt == 2:
                raise RuntimeError(f"{urllib.parse.urlsplit(url).path}: {e}") from None
        time.sleep(20 * (attempt + 1))


def endpoint(name):
    return SYNC_URL.replace("sync.php", name)


def pull_rows():
    """Every live row. A page is ordered by change, so a row edited while this
    runs simply turns up again later: the last one seen wins."""
    rows, since = {}, 0
    while True:
        page = get(f"{endpoint('records.php')}?since={since}&limit={PAGE}")
        if not isinstance(page.get("changes"), list):
            raise RuntimeError("records.php: unexpected reply")
        for c in page["changes"]:
            key = (c["coll"], c["id"])
            if c.get("deleted"):
                rows.pop(key, None)
            else:
                rows[key] = {"coll": c["coll"], "id": c["id"], "rev": c["rev"], "updatedAt": c.get("updatedAt"), "data": c["data"]}
        if not page.get("more"):
            return list(rows.values())
        if page["seq"] <= since:
            raise RuntimeError("records.php: paging did not move on")
        since = page["seq"]


def pull_connections(previous):
    """Every connection; those whose revision hasn't moved come from `previous`."""
    index = get(f"{endpoint('sync-connections.php')}?index=1")
    if not isinstance(index, list):
        raise RuntimeError("sync-connections.php: unexpected reply")
    old = {c["id"]: c for c in previous}
    out = []
    for item in index:
        have = old.get(item["id"])
        if have and have.get("rev") == item["rev"] and have.get("updatedAt") == item.get("updatedAt") and have.get("data") is not None:
            out.append(have)
            continue
        rec = get(f"{endpoint('sync-connections.php')}?id={urllib.parse.quote(item['id'])}")
        if rec.get("data") is not None:  # deleted between the two requests
            out.append(rec)
        time.sleep(0.1)
    return out


def counts_of(backup, connections):
    per = {}
    for r in backup["rows"]:
        per[r["coll"]] = per.get(r["coll"], 0) + 1
    return {"rows": len(backup["rows"]), "perCollection": per, "connections": len(connections),
            "documentBytes": len(json.dumps(backup["wholeDoc"])), "documentRev": backup.get("documentRev")}


def shrunk(before, now):
    out = []
    for key in ("rows", "connections", "documentBytes"):
        b, n = before.get(key) or 0, now.get(key) or 0
        if b >= 10 and n < b * SHRINK_SHARE:
            out.append(f"{key}: {b} before, {n} now")
    for coll, b in (before.get("perCollection") or {}).items():
        n = (now.get("perCollection") or {}).get(coll, 0)
        if b >= 10 and n < b * SHRINK_SHARE:
            out.append(f"{coll}: {b} rows before, {n} now")
    return out


def write_json(path, value):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, separators=(",", ":"))
        f.flush()
        os.fsync(f.fileno())


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def days(out):
    root = os.path.join(out, "daily")
    if not os.path.isdir(root):
        return []
    return sorted(d for d in os.listdir(root) if len(d) == 10 and d[4] == d[7] == "-")


def load(out, day, name):
    with open(os.path.join(out, "daily", day, name), encoding="utf-8") as f:
        return json.load(f)


def prune(out, today):
    """Keeps KEEP_DAYS days, plus the first copy of each of KEEP_MONTHS months."""
    have = days(out)
    first = {}
    for d in have:
        first.setdefault(d[:7], d)
    monthly = {first[m] for m in sorted(first)[-KEEP_MONTHS:]}
    cutoff = time.strftime("%Y-%m-%d", time.gmtime(time.time() - KEEP_DAYS * 86400))
    for d in have:
        if d < cutoff and d not in monthly and d != today:
            shutil.rmtree(os.path.join(out, "daily", d))
            log(f"removed old copy {d}")


def run_once(out=None):
    out = out or OUT
    today = time.strftime("%Y-%m-%d", time.gmtime())
    earlier = [d for d in days(out) if d < today]
    prev_counts, prev_connections = {}, []
    if earlier:
        try:
            prev_counts = load(out, earlier[-1], "counts.json")
            prev_connections = load(out, earlier[-1], "connections.json")["connections"]
        except (OSError, ValueError, KeyError) as e:
            log(f"could not read the previous copy ({e}); taking everything afresh")
    # A read-only visitor: a very high format only says "never too old to read".
    doc = get(f"{SYNC_URL}?format=999999")
    if "data" not in doc:
        raise RuntimeError("sync.php: unexpected reply")
    backup = {"kind": "dashboard-store-backup", "madeAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
              "documentRev": doc.get("rev"), "wholeDoc": doc["data"], "rows": pull_rows()}
    connections = pull_connections(prev_connections)
    counts = counts_of(backup, connections)

    final = os.path.join(out, "daily", today)
    part = final + ".part"
    shutil.rmtree(part, ignore_errors=True)
    os.makedirs(part)
    write_json(os.path.join(part, "store-backup.json"), backup)
    write_json(os.path.join(part, "connections.json"), {"kind": "dashboard-connections-backup", "connections": connections})
    counts["sha256"] = {n: sha(os.path.join(part, n)) for n in ("store-backup.json", "connections.json")}
    write_json(os.path.join(part, "counts.json"), counts)
    # A second run today must not replace a fuller copy from this morning.
    if os.path.isdir(final):
        if shrunk(load(out, today, "counts.json"), counts):
            final = f"{final}-{time.strftime('%H%M%S', time.gmtime())}-smaller"
        else:
            shutil.rmtree(final)
    os.rename(part, final)
    problems = shrunk(prev_counts, counts)
    log(f"backup ok: {os.path.basename(final)}, {counts['rows']} records, {counts['connections']} connections, document {counts['documentBytes']} bytes")
    if not backup["rows"] and not prev_counts:
        problems.append("no records at all on the first run: is the record store in use?")
    if problems:
        log("MUCH SMALLER than the copy before, nothing pruned: " + "; ".join(problems))
        return problems
    prune(out, today)
    return []


def check(out=None):
    out = out or OUT
    have = days(out)
    if not have:
        log("no copies yet")
        return False
    day = have[-1]
    counts = load(out, day, "counts.json")
    bad = [n for n, want in counts["sha256"].items() if sha(os.path.join(out, "daily", day, n)) != want]
    again = counts_of(load(out, day, "store-backup.json"), load(out, day, "connections.json")["connections"])
    if bad or again["rows"] != counts["rows"] or again["connections"] != counts["connections"]:
        log(f"check FAILED for {day}: {', '.join(bad) or 'counts differ'}")
        return False
    log(f"check ok: newest is {day}, {len(have)} days kept, {counts['rows']} records, {counts['connections']} connections")
    for coll, n in sorted(counts["perCollection"].items()):
        log(f"  {coll}: {n}")
    return True


def from_sqlite(store, document, target):
    """The restore file for one of the host's own nightly snapshots."""
    # immutable: never create -wal/-shm files beside the only good copy.
    uri = "file:" + urllib.parse.quote(os.path.abspath(store).replace("\\", "/")) + "?mode=ro&immutable=1"
    if os.path.exists(store + "-wal") and os.path.getsize(store + "-wal"):
        raise SystemExit(f"{store}-wal is not empty: this is a raw copy of a live store with changes still in "
                         "that file. Use a nightly snapshot, or open a COPY of both files with sqlite first.")
    db = sqlite3.connect(uri, uri=True)
    try:
        state = db.execute("PRAGMA integrity_check").fetchone()[0]
        if state != "ok":
            raise SystemExit(f"{store} is damaged ({state[:200]}). Try an earlier snapshot.")
        users = [u for (u,) in db.execute("SELECT DISTINCT user_id FROM records")]
        if users not in ([], ["owner"]):
            log(f"several users in this store ({len(users)}); taking only the owner's rows")
        rows = [{"coll": c, "id": i, "rev": r, "updatedAt": t, "data": json.loads(d)} for c, i, r, t, d in db.execute(
            "SELECT coll, id, rev, updated_at, data FROM records WHERE deleted = 0 AND data IS NOT NULL AND user_id = 'owner' ORDER BY coll, id")]
    finally:
        db.close()
    backup = {"kind": "dashboard-store-backup", "madeAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "wholeDoc": None, "rows": rows}
    if document:
        with open(document, encoding="utf-8") as f:
            doc = json.load(f)
        backup["wholeDoc"], backup["documentRev"] = doc.get("data"), doc.get("rev")
    if os.path.exists(target):
        raise SystemExit(f"{target} already exists: choose another name")
    write_json(target, backup)
    counts = counts_of(backup, [])
    log(f"wrote {target}: {counts['rows']} records, document {'included' if document else 'NOT included'}")
    for coll, n in sorted(counts["perCollection"].items()):
        log(f"  {coll}: {n}")


def alert(text):
    bot, chat = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip(), os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not bot or not chat:
        log("no Telegram set, so the alert is only in this log")
        return
    try:
        body = json.dumps({"chat_id": chat, "text": text}).encode()
        req = urllib.request.Request(f"https://api.telegram.org/bot{bot}/sendMessage", body, {"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as r:
            log(f"alert sent: {json.load(r).get('ok')}")
    except (urllib.error.URLError, OSError, ValueError) as e:
        log(f"alert failed: {type(e).__name__}")  # the URL holds the token, so not the message


def attempt():
    """True when a good, full-sized copy was made."""
    try:
        problems = run_once()
    except Exception as e:  # noqa: BLE001 - a nightly job must survive anything
        log(f"backup FAILED: {e}")
        return f"Dashboard alert: the NAS backup FAILED.\n{e}\nOlder copies are kept."
    if problems:
        return ("Dashboard alert: possible data loss. The NAS backup holds much less than the one before:\n"
                + "\n".join(problems[:10]) + "\nIf you didn't clear it out yourself, see the data-loss runbook. Older copies are kept.")
    return None


def main(argv):
    if argv and argv[0] == "--from-sqlite":
        if len(argv) not in (3, 4):
            sys.exit("--from-sqlite <store.sqlite> [<document.json>] <out.json>")
        from_sqlite(argv[1], argv[2] if len(argv) == 4 else None, argv[-1])
        return 0
    if argv and argv[0] == "--check":
        return 0 if check() else 1
    if not SYNC_URL.endswith("sync.php") or not SECRET:
        sys.exit("Set DASHBOARD_SYNC_URL (ending in sync.php) and DASHBOARD_SECRET")
    if argv and argv[0] == "--once":
        message = attempt()
        if message:
            alert(message)
        return 1 if message else 0
    log(f"dashboard-backup ready: daily after {HOUR:02d}:00, {KEEP_DAYS} days and {KEEP_MONTHS} months kept in {OUT}")
    failed = 0
    while True:
        today = time.strftime("%Y-%m-%d", time.gmtime())
        have = days(OUT)
        if today not in have and (time.localtime().tm_hour >= HOUR or not have):
            message = attempt()
            made = today in days(OUT)
            failed = 0 if made else failed + 1
            # One outage is normal: say so after the third try, then once a day.
            if message and (made or failed == 3 or failed % 24 == 0):
                alert(message)
        time.sleep(3600)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
