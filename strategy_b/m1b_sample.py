#!/usr/bin/env python3
"""
m1b_sample.py: a BLINDED sample of Strategy B entries for the M1b cost measurement (roadmap M1b).

Why blinded: the question is "what does it really cost to get in?", asked BEFORE anyone looks at returns, so the
answer cannot be bent by how the strategy did. This tool therefore:
  * runs the base rules (long-only, paper replica) internally over the DEV-A days, with ALL its output suppressed,
    in a temporary folder, with a throw-away trial log (nothing is added to experiments/trials.csv: no performance
    statistic is computed for anyone to see, so no result is evaluated);
  * keeps ONLY non-performance columns of the triggered entries (day, ticker, side, entry minute, trigger price,
    the model's raw fill and executed entry price, the stop distance in $, ATR, RVOL). No exit, no P&L, no R multiple;
  * draws a seeded sample, stratified by year, so every year is represented.
If someone opens the temporary trades file they have looked at DEV-A returns: do not. The sample file is all you need.

Next steps (all market data only; see docs/START-HERE-M1.md):
  python fetch_b_data.py ticks --trades data/m1b_sample.csv           # tick prints of each entry minute
  python fetch_b_data.py trigger_quotes --trades data/m1b_sample.csv  # the NBBO at the first print through the trigger
  python m1b_report.py --sample data/m1b_sample.csv                   # cost in $, bp and R vs the model

Usage:
  python m1b_sample.py --data data [--start 2016-01-01 --end 2020-12-31] [--n 400] [--seed 7]
"""
from __future__ import annotations

import argparse
import contextlib
import io
import os
import re
import sys
import tempfile

import numpy as np
import pandas as pd

import b_mvb as B

# the only columns ever read from the temporary trades file (usecols): nothing about outcomes
KEEP = ["filled", "day", "ticker", "side", "entry_t", "entry_px", "r_ps", "atr14", "rvol"]
SAMPLE_COLS = ["day", "ticker", "side", "entry_t", "trigger", "raw_fill_model", "entry_px_model", "model_cost_ps",
               "r_ps", "atr14", "rvol", "filled", "same_bar_stop"]
# column names that would reveal an outcome; the tests assert none of them can appear in the sample
OUTCOME_COLUMNS = {"r_net", "r_gross", "ret_net", "exit_px", "exit_t", "exit_reason", "reason", "pnl", "same_bar_source"}


def run_base_blind(data_dir: str, start: str, end: str) -> pd.DataFrame:
    """Run the base rules over [start, end] with every printed line and file hidden; return the non-outcome columns of
    its FILLED entries."""
    daily, minutes = os.path.join(data_dir, "daily.csv"), os.path.join(data_dir, "minutes")
    with tempfile.TemporaryDirectory(prefix="m1b_blind_") as tmp:
        sink = io.StringIO()
        with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            out = B.main(["--daily", daily, "--minutes", minutes, "--start", start, "--end", end, "--nulls", "0",
                          "--no-short-shadow", "--gate-reps", "10", "--out", tmp,
                          "--trial-log", os.path.join(tmp, "throwaway_trials.csv")])
        tr = pd.read_csv(os.path.join(out, "trades.csv"), usecols=KEEP, dtype={"ticker": str}, low_memory=False)
    return tr[tr["filled"].astype(bool)].reset_index(drop=True)


def stratified(tr: pd.DataFrame, n: int, seed: int) -> pd.DataFrame:
    """About n entries, the same number from every calendar year (fewer where a year has fewer), seeded."""
    years = sorted(tr["day"].str[:4].unique())
    per = int(np.ceil(n / max(1, len(years))))
    parts = [g.sample(n=min(per, len(g)), random_state=seed) for _, g in tr.groupby(tr["day"].str[:4])]
    out = pd.concat(parts, ignore_index=True)
    if len(out) > n:
        out = out.sample(n=n, random_state=seed)
    return out.sort_values(["day", "ticker"]).reset_index(drop=True)


def add_trigger_columns(s: pd.DataFrame, data_dir: str, or_minutes: int = 5) -> pd.DataFrame:
    """Trigger = the opening-range high (long) / low (short), read from the day's minute file; raw fill = the model's
    fill before costs (max(trigger, open of the entry bar) for a long); model cost per share = executed - raw fill."""
    files = B.minute_files(os.path.join(data_dir, "minutes"))
    rows = []
    for day, g in s.groupby("day"):
        m = B.load_minutes(files[day])
        for r in g.itertuples(index=False):
            b = m[m["ticker"] == r.ticker]
            orb = b[(b["tmin"] >= B.OPEN_MIN) & (b["tmin"] < B.OPEN_MIN + or_minutes)]
            entry_bar = b[b["tmin"] == int(r.entry_t)]
            if orb.empty or entry_bar.empty:
                continue
            side = int(r.side)
            trig = float(orb["h"].max() if side > 0 else orb["l"].min())
            o = float(entry_bar["o"].iloc[0])
            raw = max(trig, o) if side > 0 else min(trig, o)
            rows.append(dict(day=day, ticker=r.ticker, side=side, entry_t=int(r.entry_t), trigger=trig,
                             raw_fill_model=raw, entry_px_model=float(r.entry_px),
                             model_cost_ps=side * (float(r.entry_px) - raw), r_ps=float(r.r_ps),
                             atr14=float(r.atr14), rvol=float(r.rvol), filled=True, same_bar_stop=True))
    return pd.DataFrame(rows, columns=SAMPLE_COLS)


def build(data_dir: str, start: str, end: str, n: int, seed: int) -> pd.DataFrame:
    for name, v in (("start", start), ("end", end)):
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v):
            sys.exit(f"--{name} must be YYYY-MM-DD")
    if end >= B.HOLDOUT_START:
        sys.exit(f"HOLDOUT GUARD: --end {end} reaches the holdout (>= {B.HOLDOUT_START}). The M1b sample is DEV only.")
    tr = run_base_blind(data_dir, start, end)
    if tr.empty:
        sys.exit("no triggered entries in that range (is the data downloaded?)")
    s = add_trigger_columns(stratified(tr, n, seed), data_dir)
    if (s["model_cost_ps"] < -1e-9).any():
        sys.exit("internal check failed: a model entry price below its raw fill (cost < 0)")
    return s


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", default="data")
    ap.add_argument("--start", default="2016-01-01")
    ap.add_argument("--end", default="2020-12-31")
    ap.add_argument("--n", type=int, default=400, help="about this many entries (the review suggests 300-500)")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--out", default=None, help="default: <data>/m1b_sample.csv")
    a = ap.parse_args(argv)
    s = build(a.data, a.start, a.end, a.n, a.seed)
    out = a.out or os.path.join(a.data, "m1b_sample.csv")
    s.to_csv(out, index=False)
    print(f"m1b sample: {len(s)} entries over {s['day'].nunique()} days, years "
          f"{', '.join(sorted(s['day'].str[:4].unique()))} -> {out}  (no outcome columns; nothing logged as a trial)")
    return out


if __name__ == "__main__":
    main()
