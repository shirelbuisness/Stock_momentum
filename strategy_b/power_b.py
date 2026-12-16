#!/usr/bin/env python3
"""
power_b.py: how often would the holdout pass gate say ALIVE if the strategy had a given TRUE edge?

Why: the gate stacks t >= 2, Sharpe, drawdown, trade count, months, quarters and top-5-ticker items. Each is
sensible alone; together they can reject a real edge most of the time. This measures it BEFORE we sign, so the bar
and the veto-vs-description choices are made knowingly (external review, 16.12.2026, item 4).

Method (a simulation, not a result about the strategy):
  1. Take the per-trade table of ONE version from a finished b_mvb.py run (trades.csv): the realistic SHAPE of trades
     (win rate, fat tails, trades per day, same-day clustering, tickers).
  2. Shift every trade's net R by a constant so the mean net R equals the TRUE edge mu being tested (the 1x return of
     each trade moves by the same dollars: delta * r_ps / entry price). Shape and variance stay.
  3. Draw `n_days` whole days with replacement (a day's trades always stay together), label them with holdout-length
     calendar days, and score the resample with b_mvb.summarize (the report's own code).
  4. Apply the SIMULATABLE holdout items with gate_b's own constants and count passes.

Simulatable (single-run) items: 1 mean net R >= bar and t >= 2 | 2 Sharpe 1x | 5b max DD 1x | 6a trades | 6b quarters
| 6c months | 6d positive without the top-5 tickers.
NOT simulatable here (need nulls, a trial log or reruns): 3 nulls, 4 DSR, 5a 2x slippage, 7 breakeven slippage, Holm.
So the joint rate is an UPPER BOUND of the real gate's pass rate.

The result depends on the trade shape you feed in. On synthetic trades it is only indicative; rerun it on the real
DEV-A trades (same command) before relying on it.

Usage:
  python power_b.py --run runs/<run> [--variant B-v1__base] [--bar 0.08] [--mus 0,0.05,0.08,0.15,0.25]
                    [--days 502] [--sims 500] [--seed 0]
Writes power_b.md / power_b.json next to the run.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

import numpy as np
import pandas as pd

import b_mvb as B
import gate_b as GB

HOLDOUT_LABEL_START, HOLDOUT_LABEL_END = "2024-01-02", "2025-12-31"   # labels only (the run never sees real 2024+ data)
DEFAULT_MUS = (0.0, 0.05, 0.08, 0.15, 0.25)
ITEMS = ("1", "2", "5b", "6a", "6b", "6c", "6d")
ITEM_NAMES = {"1": "mean>=bar & t>=2", "2": "Sharpe 1x", "5b": "max DD 1x", "6a": "trades>=1000",
              "6b": "quarters", "6c": "months", "6d": "ex top-5 tickers"}
CORE = ("1", "2", "5b", "6a", "6d")          # without the calendar-hit-rate items 6b / 6c


def day_labels(n_days: int) -> list[str]:
    """n_days calendar labels spread evenly over the holdout window (labels only; the real window has ~502 sessions)."""
    bd = pd.bdate_range(HOLDOUT_LABEL_START, HOLDOUT_LABEL_END)
    if n_days > len(bd):
        raise ValueError(f"at most {len(bd)} days")
    pick = np.round(np.linspace(0, len(bd) - 1, n_days)).astype(int)
    return [d.strftime("%Y-%m-%d") for d in bd[pick]]


def prepare(trades: pd.DataFrame) -> dict:
    """Filled trades of one version as flat arrays grouped by day (sorted by day, then entry time)."""
    f = trades[trades["filled"]].sort_values(["day", "entry_t"]).reset_index(drop=True)
    if f.empty:
        raise ValueError("no filled trades")
    days, start, count = np.unique(f["day"].to_numpy(), return_index=True, return_counts=True)
    return dict(r_net=f["r_net"].to_numpy(float), r_gross=f["r_gross"].to_numpy(float), ret_net=f["ret_net"].to_numpy(float),
                r_ps=f["r_ps"].to_numpy(float), entry=np.abs(f["entry_px"].to_numpy(float)),
                entry_t=f["entry_t"].to_numpy(float),
                ticker=f["ticker"].astype(str).to_numpy() if "ticker" in f else np.array(["?"] * len(f)),
                start=start, count=count, n_days_src=len(days))


def recentre(p: dict, mu: float) -> dict:
    """Shift every trade so the mean net R over ALL source trades equals mu; the 1x return moves by the same dollars."""
    delta = mu - p["r_net"].mean()
    q = dict(p)
    q["r_net"] = p["r_net"] + delta
    q["r_gross"] = p["r_gross"] + delta
    q["ret_net"] = p["ret_net"] + delta * p["r_ps"] / p["entry"]
    return q


def resample(q: dict, labels: list[str], rng) -> pd.DataFrame:
    """Draw len(labels) whole days with replacement from the source days; return a trades table on `labels`."""
    n = len(labels)
    pick = rng.integers(0, len(q["count"]), n)
    cnt = q["count"][pick]
    total = int(cnt.sum())
    day_idx = np.repeat(np.arange(n), cnt)
    first = np.repeat(q["start"][pick], cnt)
    offs = np.arange(total) - np.repeat(np.cumsum(cnt) - cnt, cnt)
    g = first + offs
    lab = np.asarray(labels)[day_idx]
    return pd.DataFrame(dict(
        filled=True, day=lab, ticker=q["ticker"][g], entry_t=q["entry_t"][g], r_net=q["r_net"][g], r_gross=q["r_gross"][g],
        ret_net=q["ret_net"][g], same_bar_stop=False, same_bar_source="", reason="x"))


def check_items(s: dict, bar: float) -> dict:
    """The simulatable holdout items on a b_mvb.summarize() dict, with gate_b's constants (same rules as gate_b.holdout)."""
    def f(x):
        try:
            return float(x)
        except (TypeError, ValueError):
            return float("nan")
    q = str(s.get("quarters_pos", ""))
    qp = int(q.split("/")[0]) if "/" in q else -1
    mean, t = f(s.get("mean_R_net")), f(s.get("t_net"))
    return {
        "1": bool(mean >= bar and t >= GB.PASS_T),
        "2": bool(f(s.get("sharpe_1x")) >= GB.PASS_SHARPE),
        "5b": bool(f(s.get("max_dd_1x")) < GB.PASS_DD_1X),
        "6a": bool(f(s.get("trades")) >= GB.PASS_TRADES),
        "6b": bool(qp >= GB.PASS_QUARTERS),
        "6c": bool(f(s.get("pct_pos_months")) >= GB.PASS_MONTHS),
        "6d": bool(f(s.get("mean_R_net_ex_top5_tickers")) > 0),
    }


def power(trades: pd.DataFrame, mus=DEFAULT_MUS, bar: float = 0.08, n_days: int = 502, sims: int = 500, seed: int = 0,
          top_n: int = 20) -> dict:
    p = prepare(trades)
    labels = day_labels(n_days)
    rows = []
    for mu in mus:
        q = recentre(p, mu)
        rng = np.random.default_rng(seed)          # same day draws for every mu: curves are comparable and monotone
        hits = {k: 0 for k in ITEMS}
        core = full = 0
        n_trades = 0
        for _ in range(sims):
            tr = resample(q, labels, rng)
            c = check_items(B.summarize(tr, labels, top_n), bar)
            for k in ITEMS:
                hits[k] += c[k]
            core += all(c[k] for k in CORE)
            full += all(c.values())
            n_trades += len(tr)
        rows.append(dict(mu=float(mu), trades_per_day=n_trades / sims / n_days,
                         items={k: hits[k] / sims for k in ITEMS}, joint_core=core / sims, joint_all=full / sims))
    need = None
    xs = [r["mu"] for r in rows]
    ys = [r["joint_all"] for r in rows]
    for i in range(1, len(rows)):
        if ys[i] >= 0.8 > ys[i - 1]:
            need = xs[i - 1] + (0.8 - ys[i - 1]) / (ys[i] - ys[i - 1]) * (xs[i] - xs[i - 1])
            break
    return dict(bar=bar, n_days=n_days, sims=sims, seed=seed, top_n=top_n, source_trades=int(len(p["r_net"])),
                source_days=int(p["n_days_src"]), source_mean_R=float(p["r_net"].mean()),
                source_sd_R=float(p["r_net"].std(ddof=1)), source_win_rate=float((p["r_net"] > 0).mean()),
                rows=rows, mu_for_80pct_joint_all=need)


def write(res: dict, path_md: str, path_json: str, label: str) -> None:
    L = [f"# Gate power: how often would the holdout gate pass at a given TRUE edge? ({label})", "",
         f"Source trade shape: {res['source_trades']} trades on {res['source_days']} days, SD {res['source_sd_R']:.2f}R per trade, "
         f"win rate {100 * res['source_win_rate']:.1f}%. {res['sims']} resamples of {res['n_days']} whole days per edge level, "
         f"net-R bar {res['bar']:g}R, seed {res['seed']}. Shown: % of resamples that pass.", "",
         "Only the single-run items are simulated (1, 2, 5b, 6a-6d). Items 3 (nulls), 4 (DSR), 5a (2x slippage), 7 (breakeven slippage) "
         "and Holm are NOT, so **the joint column is an upper bound** of the real gate's pass rate. The result depends on the "
         "trade shape above: on synthetic trades it is indicative only; rerun on the real DEV-A trades.", "",
         "| true mean net R | trades/day | " + " | ".join(ITEM_NAMES[k] for k in ITEMS) + " | **all simulated items** | **without months & quarters** |",
         "|---|---|" + "---|" * (len(ITEMS) + 2)]
    for r in res["rows"]:
        L.append(f"| {r['mu']:+.2f} | {r['trades_per_day']:.1f} | " + " | ".join(f"{100 * r['items'][k]:.0f}%" for k in ITEMS)
                 + f" | **{100 * r['joint_all']:.0f}%** | **{100 * r['joint_core']:.0f}%** |")
    nd = res["mu_for_80pct_joint_all"]
    L += ["", f"True edge needed for an 80% chance to pass all simulated items: "
              + (f"about {nd:+.2f}R (linear interpolation on the grid)." if nd is not None else "outside the grid (add larger mu values).")]
    with open(path_md, "w") as f:
        f.write("\n".join(L) + "\n")
    with open(path_json, "w") as f:
        json.dump(res, f, indent=2)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", required=True, help="a finished b_mvb.py run folder (needs trades.csv)")
    ap.add_argument("--variant", default=None, help="variant id (default: the first = base)")
    ap.add_argument("--bar", type=float, required=True, choices=[0.05, 0.08], help="net-R bar (the prereg's open choice)")
    ap.add_argument("--mus", default=",".join(str(m) for m in DEFAULT_MUS))
    ap.add_argument("--days", type=int, default=502, help="holdout length in sessions (2024-25 has about 502)")
    ap.add_argument("--sims", type=int, default=500)
    ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args(argv)
    cfg = json.load(open(os.path.join(a.run, "config.json")))
    if cfg["args"]["end"] >= GB.HOLDOUT[0]:
        sys.exit("power_b.py uses DEV trade shapes only; this run reaches the holdout period. Use a DEV run.")
    tr = pd.read_csv(os.path.join(a.run, "trades.csv"), dtype={"ticker": str}, low_memory=False)
    ver = a.variant or tr["variant"].iloc[0]
    sub = tr[tr["variant"] == ver]
    if sub.empty:
        sys.exit(f"version {ver} not in {a.run}")
    top_n = next((v["knobs"].get("top_n", 20) for v in cfg["variants"] if v["id"] == ver), 20)
    res = power(sub, [float(x) for x in a.mus.split(",")], a.bar, a.days, a.sims, a.seed, top_n)
    write(res, os.path.join(a.run, "power_b.md"), os.path.join(a.run, "power_b.json"), ver)
    print(open(os.path.join(a.run, "power_b.md")).read())
    return res


if __name__ == "__main__":
    main()
