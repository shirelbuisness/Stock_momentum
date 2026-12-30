#!/usr/bin/env python3
"""
m1b_overlap.py: would the free plan's IEX feed pick the same 20 stocks as SIP at 09:35? (roadmap M1b; night-log decision 12)

The backtest ranks names by relative volume on SIP (all venues). A live instance on the free Alpaca plan only gets IEX at
09:35, a small and uneven slice of the volume. This measures, on N past DEV days (stratified by year, seeded), how much the
two selections overlap, using the SAME code the paper shadow logger uses (`shadow_day_b.candidates_for`): per day, run the
selection once with the SIP feed (the backtest's view) and once with IEX (the free live view, with an IEX baseline).

  overlap(day) = |IEX picks ∩ SIP picks| / |SIP picks|          (days where SIP picked nothing are listed, not counted)

Checks (PROPOSED thresholds; agree on them BEFORE running; they are arguments and are recorded in the JSON):
  mean overlap >= 0.80 and median overlap >= 0.80   (>= 16 of 20 names on a typical day; the prereg's paper -> live gate uses 80%)
  A FAIL means: a paid real-time SIP plan, or a different way to rank at 09:35, before paper trading. It says nothing about
  whether the strategy has an edge.
Needs >= 20 usable days, else NOT EVALUABLE. Market data only; DEV days only (< 2024-01-01).

Usage:
  python m1b_overlap.py --data data [--start 2016-03-01 --end 2020-12-31] [--days 60] [--seed 7] [--out data]
Calls: each sampled day needs the IEX opening bars of the 19 sessions before it for the baseline (about 7 calls per session) plus its own SIP and IEX bars: roughly 130 calls per day, so 60 days is about 8,000 calls (about 40 minutes at 190 a minute).
The IEX baseline is cached under data/minutes_iex_opening_5m/, so a rerun or a nearby day is cheap.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys

import numpy as np
import pandas as pd

import b_mvb as B
import fetch_b_data as F
import nyse_calendar as NC
import shadow_day_b as S

MIN_MEAN, MIN_MEDIAN, MIN_DAYS, WARMUP_SESSIONS = 0.80, 0.80, 20, 20


def sample_days(data_dir: str, start: str, end: str, n: int, seed: int) -> list[str]:
    """Seeded, stratified by year; only sessions with enough history for the RVOL baseline (>= WARMUP_SESSIONS before)."""
    days = F.trading_days(data_dir)
    ok = [d for i, d in enumerate(days) if i >= WARMUP_SESSIONS and start <= d <= end]
    if not ok:
        return []
    years = sorted({d[:4] for d in ok})
    per = int(np.ceil(n / len(years)))
    rng = np.random.default_rng(seed)
    pick: list[str] = []
    for y in years:
        pool = [d for d in ok if d[:4] == y]
        pick += [str(d) for d in rng.choice(pool, size=min(per, len(pool)), replace=False)]
    if len(pick) > n:
        pick = [str(d) for d in rng.choice(pick, size=n, replace=False)]
    return sorted(pick)


def selections(client, data_dir: str, days: list[str], var: B.Variant) -> pd.DataFrame:
    """One row per (day, feed, ticker): the names each feed would pick at the decision time, with their RVOL."""
    rows = []
    for day in days:
        for feed in ("sip", "iex"):
            with B.calendar_context(NC.early_close_map(day, day), strict=True, source="bundled"):
                cand = S.candidates_for(client, data_dir, day, var, feed)[0]
            rows += [dict(day=day, feed=feed, ticker=r["ticker"], rvol=float(r["rvol"])) for _, r in cand.iterrows()]
    return pd.DataFrame(rows, columns=["day", "feed", "ticker", "rvol"])


def overlap_table(sel: pd.DataFrame) -> pd.DataFrame:
    """Per day: IEX picks that SIP also picked, as a share of SIP's picks. Days with no SIP pick are dropped (counted elsewhere)."""
    sip = sel[sel["feed"] == "sip"].groupby("day")["ticker"].apply(set)
    iex = sel[sel["feed"] == "iex"].groupby("day")["ticker"].apply(set)
    out = []
    for d in sorted(sip.index):
        a, b = iex.get(d, set()), sip[d]
        out.append(dict(day=d, sip_n=len(b), iex_n=len(a), common=len(a & b), overlap=len(a & b) / len(b) if b else np.nan))
    return pd.DataFrame(out, columns=["day", "sip_n", "iex_n", "common", "overlap"])


def evaluate(t: pd.DataFrame, n_requested: int, min_mean=MIN_MEAN, min_median=MIN_MEDIAN, min_days=MIN_DAYS) -> dict:
    res = dict(days_requested=int(n_requested), days_usable=int(len(t)),
               thresholds=dict(min_mean=min_mean, min_median=min_median, min_days=min_days))
    if len(t) < min_days:
        return {**res, "verdict": "NOT EVALUABLE", "checks": {}, "note": f"{len(t)} usable days < {min_days}"}
    ov = t["overlap"].astype(float)
    res.update(mean=float(ov.mean()), median=float(ov.median()), p10=float(ov.quantile(0.10)), worst=float(ov.min()),
               share_days_ge_80=float((ov >= 0.80).mean()), mean_sip_picks=float(t["sip_n"].mean()),
               mean_iex_picks=float(t["iex_n"].mean()),
               by_year={y: dict(days=int(len(g)), mean=float(g["overlap"].mean()), worst=float(g["overlap"].min()))
                        for y, g in t.groupby(t["day"].str[:4])})
    checks = {f"mean overlap >= {min_mean:g} ({res['mean']:.2f})": bool(res["mean"] >= min_mean),
              f"median overlap >= {min_median:g} ({res['median']:.2f})": bool(res["median"] >= min_median)}
    res["checks"] = checks
    res["verdict"] = "BOTH CHECKS PASS" if all(checks.values()) else \
        "AT LEAST ONE CHECK FAILS: free IEX ranking is not the backtest's ranking"
    return res


def write(res: dict, t: pd.DataFrame, outdir: str) -> None:
    L = ["# M1b: IEX vs SIP top-N overlap at 09:35", "",
         f"**Verdict: {res['verdict']}**" + (f" ({res['note']})" if res.get("note") else ""), "",
         f"Days requested {res['days_requested']}, usable {res['days_usable']} (a day is usable when SIP picked at least one name). "
         "overlap = IEX picks that SIP also picked / SIP picks.", ""]
    if res.get("checks"):
        L += ["| check (PROPOSED thresholds) | pass |", "|---|---|"]
        L += [f"| {c} | {'PASS' if ok else '**FAIL**'} |" for c, ok in res["checks"].items()]
        L += ["", f"Mean {res['mean']:.2f}, median {res['median']:.2f}, 10th percentile {res['p10']:.2f}, worst day {res['worst']:.2f}; "
                  f"{100 * res['share_days_ge_80']:.0f}% of days at or above 80%. Mean picks per day: SIP {res['mean_sip_picks']:.1f}, "
                  f"IEX {res['mean_iex_picks']:.1f}.", "", "| year | days | mean overlap | worst day |", "|---|---|---|---|"]
        L += [f"| {y} | {v['days']} | {v['mean']:.2f} | {v['worst']:.2f} |" for y, v in res["by_year"].items()]
    L += ["", "## What this does not measure",
          "- Only the NAMES are compared, not whether the names that differ are better or worse trades.",
          "- IEX history for old years is what the API serves today; the free live feed at 09:35 may have different latency.",
          "- Whether the free plan can also fetch the whole universe by 09:35 in time is a separate timing test with keys on the live day.",
          "- The thresholds are proposals; the ones used are recorded in the JSON."]
    os.makedirs(outdir, exist_ok=True)
    with open(os.path.join(outdir, "m1b_overlap.md"), "w") as f:
        f.write("\n".join(L) + "\n")
    with open(os.path.join(outdir, "m1b_overlap.json"), "w") as f:
        json.dump(res, f, indent=2, default=float)
    t.to_csv(os.path.join(outdir, "m1b_overlap_days.csv"), index=False)


def main(argv=None, client=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", default="data")
    ap.add_argument("--start", default="2016-03-01")
    ap.add_argument("--end", default="2020-12-31")
    ap.add_argument("--days", type=int, default=60)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--variants", default=None)
    ap.add_argument("--variant", default=None)
    ap.add_argument("--min-mean", type=float, default=MIN_MEAN)
    ap.add_argument("--min-median", type=float, default=MIN_MEDIAN)
    ap.add_argument("--min-days", type=int, default=MIN_DAYS)
    ap.add_argument("--out", default=None, help="default: --data")
    a = ap.parse_args(argv)
    for name in ("start", "end"):
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", getattr(a, name)):
            sys.exit(f"--{name} must be YYYY-MM-DD")
    if a.end >= B.HOLDOUT_START:
        sys.exit(f"HOLDOUT GUARD: --end {a.end} reaches the holdout (>= {B.HOLDOUT_START}). The overlap test is DEV only.")
    vs = B.load_variants(a.variants)
    var = next((x for x in vs if x.id == a.variant), None) if a.variant else vs[0]
    if var is None:
        sys.exit(f"unknown variant {a.variant}")
    days = sample_days(a.data, a.start, a.end, a.days, a.seed)
    if not days:
        sys.exit("no sessions in that range with enough history (is daily.csv downloaded?)")
    client = client or F.Client()
    if not client.key and client.transport == F.Client._urllib:
        sys.exit("set APCA_API_KEY_ID and APCA_API_SECRET_KEY (market data only)")
    sel = selections(client, a.data, days, var)
    t = overlap_table(sel)
    res = evaluate(t, len(days), a.min_mean, a.min_median, a.min_days)
    out = a.out or a.data
    write(res, t, out)
    sel.to_csv(os.path.join(out, "m1b_overlap_selections.csv"), index=False)
    print(open(os.path.join(out, "m1b_overlap.md")).read())
    return res


if __name__ == "__main__":
    F.load_env_file()
    main()
