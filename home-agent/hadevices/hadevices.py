"""UPS and robot vacuum readings: Home Assistant -> commands.php snapshot "ha-devices" -> dashboard.

Every 30 s it asks Home Assistant for the entities of the NUT (UPS) and Eufy integrations. It sends them on every
10 minutes, and at once when the UPS or robot status changes. It reads only: no commands, no port, stdlib only.
Keeps in /data: one line a day of the UPS's estimated time left (a falling figure means an ageing battery) and the
mains cuts it saw. Settings come from the agent's .env: HOMEASSISTANT_URL, HOMEASSISTANT_TOKEN, DASHBOARD_SYNC_URL,
DASHBOARD_SECRET."""
import json, os, re, statistics, time, urllib.error, urllib.request

POLL, PUSH, BACKOFF = 30, 600, 900
KEEP_DAYS, KEEP_EVENTS, MAX_ENTITIES = 800, 50, 120
BAD = (None, "", "unknown", "unavailable", "None")
TEMPLATE = ("{% set ns = namespace(o=[]) %}{% for i in ['nut', 'robovac_mqtt'] %}{% for e in integration_entities(i) %}"
            "{% set s = states[e] %}{% if s %}{% set ns.o = ns.o + [[i, e, s.state, device_attr(e, 'name'), s.name, "
            "s.attributes.get('unit_of_measurement'), s.last_changed.isoformat()]] %}{% endif %}{% endfor %}{% endfor %}{{ ns.o | tojson }}")
# Never sent: pictures and maps, and anything naming the home network.
SKIP_DOMAINS = {"camera", "image", "device_tracker", "button", "update", "event"}
SKIP_NAME = re.compile(r"(^|_)(ssid|ip|mac|bssid|wifi|wi_fi|serial|token|password|address)(_|$)")
UNIT_SECONDS = {"s": 1, "min": 60, "h": 3600}


def log(msg):
    print(time.strftime("[%Y-%m-%d %H:%M:%S] ") + str(msg), flush=True)


def iso(t):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))


def num(v, places=1):
    try:
        return round(float(v), places)
    except (TypeError, ValueError):
        return None


def parse_ups(rows):
    """The NUT entities as one reading, or None. Picked by the end of the entity id, so the UPS's name doesn't matter."""
    nut = [r for r in rows if r[0] == "nut"]
    if not nut:
        return None
    def pick(suffix):
        return next((r for r in nut if r[1].startswith("sensor.") and r[1].endswith(suffix) and r[2] not in BAD), None)
    val = lambda s: (pick(s) or [None] * 7)[2]
    left = pick("_battery_runtime")
    secs = num(left[2], 4) if left else None
    return {"charge": num(val("_battery_charge")), "load": num(val("_load")),
            "runtimeSec": None if secs is None else round(secs * UNIT_SECONDS.get(left[5] or "s", 1)),
            "flags": str(val("_status_data") or "").upper().split(), "status": str(val("_status") or "")[:80],
            "alarm": str(val("_alarms") or "")[:160]}


def parse_robot(rows):
    out = []
    for integ, ent, state, device, name, unit, changed in rows:
        domain, _, rest = ent.partition(".")
        if integ != "robovac_mqtt" or domain in SKIP_DOMAINS or SKIP_NAME.search(rest):
            continue
        out.append({"id": ent, "name": str(name or "")[:80], "state": None if state in BAD else str(state)[:160], "unit": unit, "changed": changed})
    return out[:MAX_ENTITIES]


class Store:
    """The daily time-left figures and the mains cuts. A cut still open when this starts again means the NAS went off."""
    def __init__(self, path):
        self.path, self.d = path, {"days": [], "events": [], "today": None}
        try:
            with open(path, encoding="utf-8") as f:
                self.d.update(json.load(f))
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as err:
            log(f"history unreadable, starting again: {err}")
        self.resumed = bool(self.d["events"] and not self.d["events"][-1].get("to"))

    def save(self):
        try:
            with open(self.path + ".tmp", "w", encoding="utf-8") as f:
                json.dump(self.d, f)
            os.replace(self.path + ".tmp", self.path)
        except OSError as err:
            log(f"history not saved: {err}")

    def add(self, ups, now):
        """Returns True when the mains went off or came back."""
        flags, ev, changed = ups["flags"], self.d["events"], False
        is_open = bool(ev and not ev[-1].get("to"))
        if "OB" in flags and not is_open:
            ev.append({"from": iso(now), "to": "", "nasOff": False})
            del ev[:-KEEP_EVENTS]
            changed = True
        elif "OL" in flags and is_open:
            ev[-1].update(to=iso(now), nasOff=self.resumed)
            changed = True
        if flags:
            self.resumed = False
        # Only a full battery on mains gives a comparable time left.
        if "OL" in flags and ups["runtimeSec"] and (ups["charge"] or 0) >= 99:
            day, t = time.strftime("%Y-%m-%d", time.gmtime(now)), self.d["today"]
            if not t or t["d"] != day:
                self.close_day()
                t = self.d["today"] = {"d": day, "r": [], "l": []}
            if not t.get("at") or now - t["at"] >= PUSH:
                t["at"] = now
                t["r"].append(ups["runtimeSec"])
                if ups["load"] is not None:
                    t["l"].append(ups["load"])
                changed = True
        if changed:
            self.save()
        return changed

    def close_day(self):
        line = self.day_line()
        if line:
            self.d["days"].append(line)
            del self.d["days"][:-KEEP_DAYS]

    def day_line(self):
        t = self.d["today"]
        if not t or not t["r"]:
            return None
        return {"d": t["d"], "runtimeSec": round(statistics.median(t["r"])), "load": round(statistics.median(t["l"]), 1) if t["l"] else None}

    def days(self):
        return self.d["days"] + ([self.day_line()] if self.day_line() else [])


def call(url, headers, body):
    req = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json", "User-Agent": "dashboard-hadevices", **headers})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode("utf-8") or "null")


class Helper:
    def __init__(self, store, ask, send, clock=time.time):
        self.store, self.ask, self.send, self.clock = store, ask, send, clock
        self.next_push, self.sent_key = 0, None

    def tick(self):
        now, error, rows = self.clock(), "", []
        try:
            rows = self.ask() or []
        except urllib.error.HTTPError as err:
            error = "Home Assistant refused the token" if err.code == 401 else f"Home Assistant HTTP {err.code}"
        except Exception as err:  # noqa: BLE001 - Home Assistant restarting is normal
            error = f"Home Assistant not answering ({type(err).__name__})"
        ups, robot = parse_ups(rows), parse_robot(rows)
        if ups:
            self.store.add(ups, now)
        key = json.dumps([error, ups and [ups["flags"], ups["alarm"]], [e["state"] for e in robot if e["id"].startswith("vacuum.") or re.search("error|fault", e["id"])]])
        if now < self.next_push and (key == self.sent_key or now < getattr(self, "hold", 0)):
            return False
        data = {"v": 1, "readAt": iso(now), "error": error, "ups": ups, "upsDays": self.store.days(), "upsEvents": self.store.d["events"], "robot": robot}
        try:
            self.send(data)
        except Exception as err:  # noqa: BLE001
            code = getattr(err, "code", None)
            wait = BACKOFF if code in (400, 401, 403, 429) else 60
            log(f"not sent ({f'HTTP {code}' if code else type(err).__name__}); next try in {wait} s" + (" - upload the new commands.php" if code == 400 else ""))
            self.next_push = self.hold = now + wait
            return False
        if self.sent_key != key:
            log(f"sent: {'UPS ' + ' '.join(ups['flags']) if ups else 'no UPS'}, {len(robot)} robot readings{', ' + error if error else ''}")
        self.next_push, self.sent_key = now + PUSH, key
        return True


def main():
    env = {k: os.environ.get(k, "").strip() for k in ("HOMEASSISTANT_URL", "HOMEASSISTANT_TOKEN", "DASHBOARD_SYNC_URL", "DASHBOARD_SECRET")}
    missing = [k for k, v in env.items() if not v]
    if missing:
        raise SystemExit("Missing in .env: " + ", ".join(missing))
    if not env["DASHBOARD_SYNC_URL"].startswith("https://") or "sync.php" not in env["DASHBOARD_SYNC_URL"]:
        raise SystemExit("DASHBOARD_SYNC_URL must start https:// and end in sync.php")
    ha = env["HOMEASSISTANT_URL"].rstrip("/") + "/api/template"
    out = env["DASHBOARD_SYNC_URL"].split("?")[0].replace("sync.php", "commands.php") + "?action=snapshot&name=ha-devices"
    helper = Helper(Store("/data/history.json"),
                    lambda: call(ha, {"Authorization": "Bearer " + env["HOMEASSISTANT_TOKEN"]}, {"template": TEMPLATE}),
                    lambda data: call(out, {"X-Sync-Secret": env["DASHBOARD_SECRET"]}, {"data": data}))
    log("started")
    while True:
        helper.tick()
        time.sleep(POLL)


if __name__ == "__main__":
    main()
