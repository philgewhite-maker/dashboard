"""Lockdown for the home agent: when to stop taking commands, and staying stopped.

The agent is locked while the file LOCKED exists in its data folder. It gets
there three ways:
  - the web host answered 423, which it does while its own lock is on
    (server/auth.php);
  - the agent has run for LOCKDOWN_SILENCE_HOURS without one good answer from
    the web host (default 72; 0 turns this off);
  - something on the NAS made the file: filewatch/, or you (`touch data/LOCKED`).

Nothing sent over the network can clear it. On the NAS, delete data/LOCKED; the
agent carries on within a poll, no restart needed. If the web host is still
locked the agent locks again at once, so unlock the host first.

Silence is counted only while the agent is running and is kept on disk: a NAS
switched off for a fortnight does not come back locked, a wrong clock does not
matter, and restarting the container does not reset it.

If the data folder can't be written the lock still holds, but only until the
agent restarts. describe() says which, and it is logged at startup.

Stdlib only.
"""
import json
import os
import time

MAX_STEP = 900  # one slow pass of the loop never counts for more than this
SAVE_EVERY = 600


class Lockdown:
    def __init__(self, data_dir, silence_hours=72, log=print, clock=time.monotonic):
        self.file = os.path.join(data_dir, "LOCKED")
        self.state = os.path.join(data_dir, "lockdown-silence.json")
        self.limit = max(0.0, float(silence_hours)) * 3600
        self.log = log
        self.clock = clock
        self.memory = None      # the reason, when the file could not be written
        self.silent = self._load()
        self.saved = self.silent
        self.last = clock()
        self.was_locked = False
        self.last_said = None

    def _load(self):
        try:
            with open(self.state, encoding="utf-8") as fh:
                return max(0.0, float(json.load(fh).get("seconds", 0)))
        except (OSError, ValueError, TypeError, AttributeError):
            return 0.0

    def _save(self):
        try:
            tmp = self.state + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"seconds": round(self.silent)}, fh)
            os.replace(tmp, self.state)
            self.saved = self.silent
        except OSError:
            pass  # describe() already said the folder isn't writable

    def lock(self, reason):
        if self.active():
            return
        try:
            with open(self.file, "x", encoding="utf-8") as fh:
                fh.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {reason}\nDelete this file to let the home agent take commands again.\n")
        except FileExistsError:
            pass
        except OSError as err:
            self.memory = reason
            self.log(f"LOCKDOWN: could not write {self.file} ({err}); locked only until this container restarts")
        self.log(f"LOCKDOWN: no longer taking commands -- {reason}")

    def active(self):
        return self.memory is not None or os.path.exists(self.file)

    def reason(self):
        if self.memory is not None:
            return self.memory
        try:
            with open(self.file, encoding="utf-8") as fh:
                return fh.readline().strip() or "LOCKED file present"
        except (OSError, UnicodeDecodeError):
            return "LOCKED file present"

    def http_error(self, code):
        """Call with the status of any refusal from the web host. Only 423 locks: an outage or a changed secret must not."""
        if code == 423:
            self.lock("the web host is locked")

    def contact(self, ok):
        """Once per pass of the main loop: did the web host give a good answer this time?"""
        now = self.clock()
        step = min(MAX_STEP, max(0.0, now - self.last))
        self.last = now
        if ok:
            self.silent = 0.0
            if self.saved:
                self._save()
            return
        if not self.limit:
            return
        self.silent += step
        if self.silent >= self.limit:
            self.lock(f"no good answer from the web host in {self.silent / 3600:.0f} hours of running")
        elif self.silent - self.saved >= SAVE_EVERY:
            self._save()

    def holding(self):
        """Top of the main loop: True means skip everything that takes orders or talks to the host."""
        if self.active():
            self.was_locked = True
            now = self.clock()
            if self.last_said is None or now - self.last_said >= 3600:
                self.last_said = now
                self.log(f"LOCKDOWN: still locked ({self.reason()}); delete {self.file} on the NAS to clear")
            self.last = now
            return True
        if self.was_locked:
            self.was_locked = False
            self.last_said = None
            self.silent = 0.0
            self._save()
            self.last = self.clock()
            self.log("LOCKDOWN: cleared, taking commands again")
        return False

    def describe(self):
        folder = os.path.dirname(self.file)
        kept = "kept across restarts" if os.path.isdir(folder) and os.access(folder, os.W_OK) else f"NOT kept across restarts: {folder} is not writable"
        window = f"after {self.limit / 3600:.0f}h without the web host" if self.limit else "never for silence"
        return f"lockdown: ready, locks on the web host's lock and {window}, {kept}{'; LOCKED NOW: ' + self.reason() if self.active() else ''}"
