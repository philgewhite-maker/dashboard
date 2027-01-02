"""python test_hadevices.py  -- no network; a made-up UPS and robot."""
import os, sys, tempfile, urllib.error
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import hadevices as h
h.log = lambda m: None
n = 0
def eq(a, b, what):
    global n; n += 1
    assert a == b, f"{what}: {a!r} != {b!r}"
def rows(flags="OL", charge="100", left="2025", unit="s", load="13", alarm="unknown"):
    r = lambda i, e, s, u=None: [i, e, s, "x", "Some name", u, "2027-01-02T00:00:00+00:00"]
    return [r("nut", "sensor.room_myups_battery_charge", charge, "%"), r("nut", "sensor.room_myups_load", load, "%"), r("nut", "sensor.room_myups_status_data", flags),
            r("nut", "sensor.room_myups_status", "Online"), r("nut", "sensor.room_myups_alarms", alarm), r("nut", "sensor.room_myups_battery_runtime", left, unit),
            r("robovac_mqtt", "vacuum.robo", "docked"), r("robovac_mqtt", "sensor.robo_error_message", "unknown"), r("robovac_mqtt", "camera.robo_map", "idle"),
            r("robovac_mqtt", "sensor.robo_wifi_ssid", "HomeNet"), r("robovac_mqtt", "sensor.robo_ip_address", "10.0.0.9"), r("robovac_mqtt", "sensor.robo_wipes_left", "90", "h")]
u = h.parse_ups(rows())
eq((u["charge"], u["load"], u["runtimeSec"], u["flags"], u["alarm"]), (100.0, 13.0, 2025, ["OL"], ""), "ups")
eq(h.parse_ups(rows(left="33.75", unit="min"))["runtimeSec"], 2025, "minutes")
eq(h.parse_ups([r for r in rows() if "runtime" not in r[1]])["runtimeSec"], None, "no time left entity")
eq(h.parse_ups(rows(flags="unavailable"))["flags"], [], "unavailable"); eq(h.parse_ups([]), None, "no ups")
eq([e["id"] for e in h.parse_robot(rows())], ["vacuum.robo", "sensor.robo_error_message", "sensor.robo_wipes_left"], "robot: no map, network name or address")
T = 1798900000
with tempfile.TemporaryDirectory() as d:
    path = os.path.join(d, "history.json"); clock, sent, state = [T], [], {"rows": rows(), "fail": None}
    def ask():
        if isinstance(state["rows"], Exception): raise state["rows"]
        return state["rows"]
    def send(x):
        if state["fail"]: raise state["fail"]
        sent.append(x)
    make = lambda: h.Helper(h.Store(path), ask, send, lambda: clock[0])
    p = make()
    eq(p.tick(), True, "first send"); clock[0] += 30; eq(p.tick(), False, "nothing new")
    state["rows"] = rows("OB DISCHRG", "97"); clock[0] += 30; eq(p.tick(), True, "mains off goes at once"); eq(sent[-1]["upsEvents"][-1]["to"], "", "cut open")
    state["rows"] = rows(); clock[0] += 120; eq(p.tick(), True, "mains back"); eq((bool(sent[-1]["upsEvents"][-1]["to"]), sent[-1]["upsEvents"][-1]["nasOff"]), (True, False), "cut closed")
    state["rows"] = rows("OB"); clock[0] += 30; p.tick()
    p = make(); state["rows"] = rows("unavailable"); clock[0] += 900; p.tick(); eq(sent[-1]["upsEvents"][-1]["to"], "", "still unknown after restart")
    state["rows"] = rows(); clock[0] += 30; p.tick(); eq(sent[-1]["upsEvents"][-1]["nasOff"], True, "NAS went off in the cut"); eq(len(sent[-1]["upsEvents"]), 2, "two cuts")
    for k in range(3):
        clock[0] += 86400; state["rows"] = rows(left=str(2000 - k * 100)); p.tick()
    eq([x["runtimeSec"] for x in sent[-1]["upsDays"]], [2025, 2000, 1900, 1800], "one line a day"); eq([x["runtimeSec"] for x in make().store.days()], [2025, 2000, 1900, 1800], "kept over a restart")
    state["rows"] = OSError("down"); clock[0] += 700; p.tick(); eq("not answering" in sent[-1]["error"], True, "HA down is reported"); eq(sent[-1]["ups"], None, "no stale UPS")
    count = len(sent); state["fail"] = urllib.error.HTTPError("u", 400, "x", {}, None); state["rows"] = rows(); clock[0] += 30
    eq(p.tick(), False, "refused"); state["fail"] = None; clock[0] += 30; eq(p.tick(), False, "waits after a refusal"); clock[0] += 900; eq(p.tick(), True, "then sends"); eq(len(sent), count + 1, "once")
    open(path, "w").write("{broken"); eq(h.Store(path).days(), [], "broken history file")
print(f"{n} checks, all passed")
