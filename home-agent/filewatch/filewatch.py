"""Reports when one of a short list of files is read.

Everything specific comes from a config file that is never in the repo
(/config/filewatch.json, see filewatch.example.json): which files, their ids,
and where to report. Each file is bind-mounted read-only into this container.

What counts: the file's CONTENT being read (inotify IN_ACCESS), or the file
being changed, moved or deleted. Merely opening it is logged only, because
listing a folder in Windows does that.

What happens: the events of SETTLE_SECONDS are taken together.
  - `sweep_min` or more different files read at once looks like a backup,
    an indexer or someone copying the whole share: reported as a sweep, which
    alerts but locks nothing.
  - otherwise each is reported to lockdown.php, which alerts and locks the web
    host; and `lock_file` is created, which stops the home agent even if the
    web host can't be reached.
  - if the web host doesn't take the report, Telegram is tried directly, and
    then both again every minute until one works.
During `learn_until` (a date) everything is logged and nothing is sent or
locked: run a week of that first and exclude whatever shows up.

Limits: inotify can't say which program or user did it, and doesn't see a file
read through a memory map or straight from the disk.

Stdlib only; Linux only (the pieces that aren't are tested apart).
"""
import ctypes
import json
import os
import select
import struct
import sys
import time
import urllib.error
import urllib.request

IN_ACCESS, IN_MODIFY, IN_ATTRIB, IN_OPEN = 0x1, 0x2, 0x4, 0x20
IN_DELETE_SELF, IN_MOVE_SELF, IN_IGNORED = 0x400, 0x800, 0x8000
MASK = IN_ACCESS | IN_MODIFY | IN_OPEN | IN_DELETE_SELF | IN_MOVE_SELF
SETTLE_SECONDS = 20
RETRY_SECONDS = 60


def log(message):
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}", flush=True)


def parse_events(buf):
    """[(watch descriptor, mask)] from one read of the inotify descriptor."""
    out, at = [], 0
    while at + 16 <= len(buf):
        wd, mask, _cookie, length = struct.unpack_from("iIII", buf, at)
        out.append((wd, mask))
        at += 16 + length
    return out


def what_happened(mask):
    if mask & (IN_DELETE_SELF | IN_MOVE_SELF):
        return "moved or deleted"
    if mask & IN_MODIFY:
        return "changed"
    if mask & IN_ACCESS:
        return "read"
    return ""


def in_quiet(now_hhmm, windows):
    for start, end in windows:
        if (start <= now_hhmm < end) if start <= end else (now_hhmm >= start or now_hhmm < end):
            return True
    return False


class Reporter:
    def __init__(self, cfg, env, say=log, post=None, clock=time.time):
        self.cfg, self.env, self.say, self.clock = cfg, env, say, clock
        self.post = post or self._post
        self.seen = {}        # id -> what, since first_at
        self.first_at = None
        self.waiting = []     # reports nobody has accepted yet
        self.next_try = 0.0
        self.recent = {}      # id -> when last reported

    @staticmethod
    def _post(url, body, headers):
        req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", **headers})
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read() or b"{}")

    def event(self, ident, mask):
        what = what_happened(mask)
        if not what:
            if mask & IN_OPEN:
                self.say(f"{ident}: opened")
            return
        if ident not in self.seen:
            self.say(f"{ident}: {what}")
            self.seen[ident] = what
        if self.first_at is None:
            self.first_at = self.clock()

    def tick(self):
        now = self.clock()
        if self.first_at is not None and now - self.first_at >= SETTLE_SECONDS:
            seen, self.seen, self.first_at = self.seen, {}, None
            self._decide(seen, now)
        if self.waiting and now >= self.next_try:
            self.waiting = [r for r in self.waiting if not self._send(r)]
            self.next_try = now + RETRY_SECONDS

    def _decide(self, seen, now):
        local = time.localtime(now)
        if time.strftime("%Y-%m-%d", local) <= self.cfg.get("learn_until", ""):
            self.say(f"learning: would have reported {', '.join(sorted(seen))}")
            return
        if in_quiet(time.strftime("%H:%M", local), self.cfg.get("quiet", [])):
            self.say(f"quiet hours: not reported: {', '.join(sorted(seen))}")
            return
        sweep = len(seen) >= max(2, int(self.cfg.get("sweep_min", 3)))
        if not sweep:
            self._lock_here(sorted(seen))
        for ident, what in sorted(seen.items()):
            if now - self.recent.get(ident, 0) < 600 and not sweep:
                continue
            self.recent[ident] = now
            self.waiting.append({"id": ident, "sweep": sweep, "detail": f"{what} at {time.strftime('%Y-%m-%d %H:%M', local)}"
                                 + (f", with {len(seen) - 1} others at once" if sweep else "")})
            if sweep:
                break  # one alert for the lot
        self.next_try = 0.0

    def _lock_here(self, ids):
        path = self.cfg.get("lock_file")
        if not path:
            return
        try:
            with open(path, "x", encoding="utf-8") as fh:
                fh.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} filewatch {' '.join(ids)}\nDelete this file to let the home agent take commands again.\n")
            self.say(f"locked the home agent ({path})")
        except FileExistsError:
            pass
        except OSError as err:
            self.say(f"COULD NOT LOCK the home agent: {err}")

    def _send(self, report):
        url, secret = self.cfg.get("report_url"), self.env.get("REPORT_SECRET")
        if url and secret:
            try:
                self.post(f"{url}?action=report", report, {"X-Lockdown-Secret": secret})
                self.say(f"{report['id']}: reported to the web host")
                return True
            except Exception as err:  # noqa: BLE001 - whatever it was, try the other way
                self.say(f"{report['id']}: the web host did not take the report ({type(err).__name__}: {err})")
        bot, chat = self.env.get("TELEGRAM_BOT_TOKEN"), self.env.get("TELEGRAM_CHAT_ID")
        if bot and chat:
            try:
                self.post(f"https://api.telegram.org/bot{bot}/sendMessage", {"chat_id": chat, "text":
                          f"NAS alert, {report['id']}\n{report['detail']}\n"
                          + ("Several files at once, so nothing was locked." if report["sweep"] else "The home agent is locked. The web host could NOT be told: lock it by hand.")}, {})
                self.say(f"{report['id']}: reported by Telegram")
                return True
            except Exception as err:  # noqa: BLE001 - the address holds the token, so only the type is logged
                self.say(f"{report['id']}: Telegram failed too ({type(err).__name__})")
        return False


def main():
    if not sys.platform.startswith("linux"):
        sys.exit("filewatch needs Linux (inotify)")
    with open(os.environ.get("FILEWATCH_CONFIG", "/config/filewatch.json"), encoding="utf-8") as fh:
        cfg = json.load(fh)
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    if fd < 0:
        sys.exit(f"inotify is not available: {os.strerror(ctypes.get_errno())}")
    watches, missing = {}, {item["id"]: item["path"] for item in cfg["files"]}
    reporter = Reporter(cfg, os.environ)

    def arm():
        for ident, path in list(missing.items()):
            wd = libc.inotify_add_watch(fd, os.fsencode(path), MASK)
            if wd >= 0:
                watches[wd] = ident
                del missing[ident]
                log(f"{ident}: watching")
    arm()
    for ident in missing:
        log(f"{ident}: NOT watched, file missing or unreadable (tried again every minute)")
    log(f"filewatch ready: {len(watches)} of {len(cfg['files'])} files" + (f", learning until {cfg['learn_until']}" if cfg.get("learn_until") else ""))
    last_arm = time.time()
    while True:
        ready, _, _ = select.select([fd], [], [], 5)
        if ready:
            for wd, mask in parse_events(os.read(fd, 65536)):
                ident = watches.get(wd)
                if ident is None:
                    continue
                reporter.event(ident, mask)
                if mask & IN_IGNORED:  # gone: watch whatever takes its place
                    del watches[wd]
                    missing[ident] = next(i["path"] for i in cfg["files"] if i["id"] == ident)
        reporter.tick()
        if missing and time.time() - last_arm > 60:
            last_arm = time.time()
            arm()


if __name__ == "__main__":
    main()
