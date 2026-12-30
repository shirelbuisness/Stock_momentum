"""The independent verifier (viz_b.py) must re-derive 100% of a run's trades, including a calendar half day,
and must FAIL on a deliberately wrong rule."""
import json

import pandas as pd

import b_mvb as B
import viz_b as V
from synth import make_market


def test_independent_verifier_matches_every_trade_incl_half_day(tmp_path):
    make_market(str(tmp_path), n_tickers=40, n_days=40, seed=78, momentum=0.1, start="2019-10-28")
    v = tmp_path / "v.json"
    v.write_text(json.dumps([{"id": "base", "knobs": {"min_avg_vol": 0}},
                             {"id": "L1", "knobs": {"min_avg_vol": 0, "stop_atr": 0.25}},
                             {"id": "L4", "knobs": {"min_avg_vol": 0, "time_stop": "10:30"}}]))
    out = B.main(["--daily", str(tmp_path / "daily.csv"), "--minutes", str(tmp_path / "minutes"),
                  "--start", "2019-11-15", "--end", "2019-12-31", "--nulls", "0", "--gate-reps", "20",
                  "--variants", str(v), "--out", str(tmp_path / "runs"), "--trial-log", str(tmp_path / "t.csv")])
    tr = pd.read_csv(f"{out}/trades.csv")
    assert (tr["day"] == "2019-11-29").any()                       # the half day is inside the test
    for var, rule in [("base", {}), ("L1", dict(stop_atr=0.25)), ("L4", dict(time_stop="10:30"))]:
        r = V.verify_all(tr, str(tmp_path / "minutes"), var, **rule)
        assert r["checked"] > 50 and r["mismatch"] == 0, (var, r["examples"])
    assert V.verify_all(tr, str(tmp_path / "minutes"), "base", stop_atr=0.11)["mismatch"] > 0


# ====================================================================== the checker itself: known answers
import numpy as np  # noqa: E402
import pytest  # noqa: E402

OR_BARS = {"09:30": (9.90, 9.95, 9.88, 9.92), "09:31": (9.92, 9.97, 9.91, 9.95), "09:32": (9.95, 10.00, 9.94, 9.97),
           "09:33": (9.97, 9.99, 9.95, 9.96), "09:34": (9.96, 9.99, 9.95, 9.98)}      # green, OR high 10.00, OR open 9.90
ZERO = dict(hs_bp=0.0, slip_ticks=0.0, slip_bp=0.0, comm=0.0)                             # costs: only the half-tick floor, 0.005


def day_bars(over: dict, flat=(10.01, 10.01, 10.01, 10.01), or_bars=None) -> pd.DataFrame:
    """A full session 09:30-15:59 of 1-minute bars: the OR, flat bars everywhere else, `over` = {HH:MM: (o,h,l,c)}."""
    rows = []
    for h in range(9, 16):
        for m in range(60):
            if (h, m) < (9, 30):
                continue
            t = f"{h:02d}:{m:02d}"
            o, hi, lo, c = (or_bars or OR_BARS).get(t) if t in (or_bars or OR_BARS) else over.get(t, flat)
            rows.append(dict(t=V.tmin(t), o=o, h=hi, l=lo, c=c))
    return pd.DataFrame(rows)


# trigger 10.00, ATR 2 -> stop distance 0.20. Cost per side = half a tick (0.005) only, so entry = fill + 0.005.
def test_checker_winner_to_the_close():
    b = day_bars({"09:35": (9.99, 10.02, 9.99, 10.01), "15:58": (10.50,) * 4})
    r = V.independent_trade(b, 2.0, **ZERO)
    assert r["reason"] == "close" and r["entry_t"] == 575 and r["exit_t"] == 958
    assert r["entry_px"] == pytest.approx(10.005)                 # max(10.00, open 9.99) + 0.005
    assert r["exit_px"] == pytest.approx(10.495)                  # close 10.50 - 0.005
    assert r["r"] == pytest.approx((10.495 - 10.005) / 0.2)       # 2.45


def test_checker_stop_gap_and_same_bar():
    stop = 10.005 - 0.2                                           # 9.805
    r = V.independent_trade(day_bars({"09:35": (9.99, 10.02, 9.99, 10.01), "10:00": (10.0, 10.0, 9.80, 9.9)}), 2.0, **ZERO)
    assert r["reason"] == "stop" and r["exit_t"] == 600
    assert r["exit_px"] == pytest.approx(stop - 0.005) and r["r"] == pytest.approx((9.80 - 10.005) / 0.2)     # -1.025
    r = V.independent_trade(day_bars({"09:35": (9.99, 10.02, 9.99, 10.01), "10:00": (9.70, 9.75, 9.65, 9.70)}), 2.0, **ZERO)
    assert r["reason"] == "stop_gap" and r["exit_px"] == pytest.approx(9.695) and r["r"] == pytest.approx((9.695 - 10.005) / 0.2)
    r = V.independent_trade(day_bars({"09:35": (9.99, 10.02, 9.80, 10.01)}), 2.0, **ZERO)                       # entry bar reaches the stop
    assert r["reason"] == "stop_same_bar" and r["exit_t"] == 575 and r["r"] == pytest.approx((9.80 - 10.005) / 0.2)


def test_checker_no_trigger_red_or_and_ohlc_path():
    assert V.independent_trade(day_bars({}, flat=(9.95,) * 4), 2.0, **ZERO) == dict(reason="no_trigger")   # only touches 10.00
    red = {"09:30": (9.98, 10.00, 9.90, 9.92), "09:31": (9.92, 9.95, 9.90, 9.91), "09:32": (9.91, 9.93, 9.89, 9.90),
           "09:33": (9.90, 9.92, 9.88, 9.89), "09:34": (9.89, 9.91, 9.87, 9.88)}
    assert V.independent_trade(day_bars({}, or_bars=red), 2.0, **ZERO) is None                          # red OR: no long
    green_dip = {"09:35": (9.99, 10.02, 9.80, 10.01), "15:58": (10.50,) * 4}                               # low BEFORE the entry
    assert V.independent_trade(day_bars(green_dip), 2.0, **ZERO)["reason"] == "stop_same_bar"            # pessimistic
    r = V.independent_trade(day_bars(green_dip), 2.0, ohlc_path=True, **ZERO)
    assert r["reason"] == "close" and r["r"] == pytest.approx((10.495 - 10.005) / 0.2)


def test_checker_time_stop_half_day_and_exit_cost_option():
    ts = {"09:35": (9.99, 10.02, 9.99, 10.01), "10:30": (10.02, 10.04, 10.01, 10.03), "10:31": (10.04, 10.06, 10.03, 10.05)}
    r = V.independent_trade(day_bars(ts), 2.0, time_stop="10:30", **ZERO)       # close 10.03 < entry + 0.5 * 0.2 = 10.105
    assert r["reason"] == "time_stop" and r["exit_t"] == 631 and r["exit_px"] == pytest.approx(10.035)
    assert r["r"] == pytest.approx((10.035 - 10.005) / 0.2)
    half = V.independent_trade(day_bars({"09:35": (9.99, 10.02, 9.99, 10.01), "12:58": (10.5,) * 4, "12:59": (1.0,) * 4,
                                         "15:58": (1.0,) * 4}), 2.0, last_bar="12:58", **ZERO)
    assert half["reason"] == "close" and half["exit_t"] == 778 and half["exit_px"] == pytest.approx(10.495)
    # exit-leg cost at the exit's own price: exit $100 -> half spread max(0.005, 100 * 3bp = 0.03) + slip max(0.01, 0.02) = 0.05
    big = V.independent_trade(day_bars({"09:35": (9.99, 10.02, 9.99, 10.01), "15:58": (100.0,) * 4}), 2.0,
                              comm=0.0, exit_cost_at_exit_px=True)
    base = V.independent_trade(day_bars({"09:35": (9.99, 10.02, 9.99, 10.01), "15:58": (100.0,) * 4}), 2.0, comm=0.0)
    assert big["exit_px"] == pytest.approx(99.95) and base["exit_px"] == pytest.approx(99.985)


# ====================================================================== differential fuzz: engine vs the independent checker
import b_mvb as B  # noqa: E402


def random_day(rng, price0: float) -> pd.DataFrame:
    """A full random session of 1-minute bars with gaps, cent rounding and exact-tick touches (the hard cases)."""
    n = 390
    p = price0
    rows = []
    for i in range(n):
        gap = rng.normal(0, 0.006) * p if rng.random() < 0.04 else 0.0
        o = round(p + gap, 2)
        c = round(o * (1 + rng.normal(0.00005, 0.0016)), 2)
        hi = round(max(o, c) + abs(rng.normal(0, 0.0012)) * o, 2)
        lo = round(min(o, c) - abs(rng.normal(0, 0.0012)) * o, 2)
        t = 570 + i
        rows.append((t, max(o, 0.05), max(hi, o, c, 0.05), max(min(lo, o, c), 0.01), max(c, 0.05)))
        p = c
    return pd.DataFrame(rows, columns=["t", "o", "h", "l", "c"])


MODES = {
    "base": (dict(), {}),
    "time_stop": (dict(time_stop="10:30", time_stop_r=0.5), dict(time_stop="10:30", time_stop_r=0.5)),
    "ohlc_path": (dict(same_bar="ohlc_path"), dict(ohlc_path=True)),
    "exit_cost_at_exit_px": (dict(exit_cost_at_exit_px=True), dict(exit_cost_at_exit_px=True)),
    "wide_stop_all_options": (dict(stop_atr=0.25, time_stop="11:00", time_stop_r=0.5, same_bar="ohlc_path",
                                   exit_cost_at_exit_px=True),
                              dict(stop_atr=0.25, time_stop="11:00", time_stop_r=0.5, ohlc_path=True, exit_cost_at_exit_px=True)),
}


@pytest.mark.parametrize("mode", list(MODES))
def test_fuzz_engine_equals_independent_checker(mode):
    knob_kw, rule_kw = MODES[mode]
    k = B.replace(B.Knobs(), **knob_kw)
    rng = np.random.default_rng(sum(map(ord, mode)))          # fixed seed per mode (hash() is salted per process)
    compared, reasons = 0, {}
    for case in range(1500):
        price = float(rng.uniform(8, 120))
        day = random_day(rng, price)
        atr = float(price * rng.uniform(0.012, 0.06))
        orb = day[(day.t >= 570) & (day.t < 575)]
        ind = V.independent_trade(day, atr, **rule_kw)
        if ind is None:
            continue                                                       # red OR: nothing to compare (long-only)
        eng_bars = day.rename(columns={"t": "tmin"})
        trig = float(orb.h.max())
        eng = B.simulate_trade(eng_bars, 1, trig, atr, k, 575, 958, float(orb.l.min()))
        if ind["reason"] == "no_trigger":
            assert not eng.filled and eng.exit_reason == "no_trigger", (mode, case)
            continue
        assert eng.filled, (mode, case, ind, eng.exit_reason)
        got = dict(entry_t=eng.entry_t, exit_t=eng.exit_t, entry_px=eng.entry_px, exit_px=eng.exit_px, r=eng.r_net, reason=eng.exit_reason)
        assert got["reason"] == ind["reason"] and got["entry_t"] == ind["entry_t"] and got["exit_t"] == ind["exit_t"], (mode, case, got, ind)
        for key in ("entry_px", "exit_px", "r"):
            assert got[key] == pytest.approx(ind[key], abs=1e-9), (mode, case, key, got, ind)
        compared += 1
        reasons[ind["reason"]] = reasons.get(ind["reason"], 0) + 1
    assert compared >= 300, (mode, compared)                               # enough real comparisons
    assert {"stop", "close"} <= set(reasons), (mode, reasons)              # the fuzz reaches the main exits
    assert reasons.get("stop_gap", 0) + reasons.get("stop_same_bar", 0) > 0, (mode, reasons)       # and the hard ones
    if "time_stop" in mode or mode.startswith("wide"):
        assert reasons.get("time_stop", 0) > 0, (mode, reasons)


@pytest.mark.parametrize("trigger", [1.12, 1.37, 16.01, 16.03, 73.57])
def test_checker_and_engine_both_enter_on_an_exact_one_cent_cross(trigger):
    """R10: a high exactly one cent above the OR high must trigger, in the independent checker AND in the engine."""
    or_bars = {"09:30": (trigger - 0.12, trigger - 0.05, trigger - 0.14, trigger - 0.08), "09:31": (trigger - 0.08, trigger - 0.02, trigger - 0.09, trigger - 0.04),
               "09:32": (trigger - 0.04, trigger, trigger - 0.06, trigger - 0.03), "09:33": (trigger - 0.03, trigger - 0.01, trigger - 0.05, trigger - 0.02),
               "09:34": (trigger - 0.02, trigger - 0.01, trigger - 0.04, trigger - 0.01)}
    flat = (trigger - 0.01,) * 4
    over = {"09:35": (trigger - 0.01, round(trigger + 0.01, 2), trigger - 0.02, trigger), "15:58": (trigger + 0.5,) * 4}
    day = day_bars(over, flat=flat, or_bars={k: tuple(round(x, 2) for x in v) for k, v in or_bars.items()})
    ind = V.independent_trade(day, trigger * 0.5, **ZERO)
    assert ind["reason"] != "no_trigger" and ind["entry_t"] == 575, (trigger, ind)
    eng = B.simulate_trade(day.rename(columns={"t": "tmin"}), 1, float(day[(day.t >= 570) & (day.t < 575)].h.max()),
                           trigger * 0.5, B.replace(B.Knobs(), commission_ps=0.0, half_spread_bp=0.0, slip_ticks=0.0, slip_bp=0.0),
                           575, 958, 0.0)
    assert eng.filled and eng.entry_t == 575
