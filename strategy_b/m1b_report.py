#!/usr/bin/env python3
"""
m1b_report.py: what does it REALLY cost to get in? Measured against the cost model, with no P&L anywhere (roadmap M1b).

Inputs (all market data; no outcome columns exist in them):
  --sample   data/m1b_sample.csv        from m1b_sample.py (blinded: trigger, the model's raw fill and executed entry price,
                                         stop distance in $)
  --tquotes  data/trigger_quotes.csv    from `fetch_b_data.py trigger_quotes`: for each entry the first print at least 1
                                         tick through the trigger and the SIP NBBO (bid, ask) prevailing at that instant
For each entry:
  fill estimate  = the ask at that moment (a buy stop becomes a market order; for a short, the bid)
  measured cost  = side * (fill estimate - the model's raw fill)           [the model's raw fill = max(trigger, entry-bar open)]
  model cost     = the sample's executed entry price minus the same raw fill (= half spread + slippage k in b_mvb.py)
  excess         = measured - model, in $, in bp of the trigger and in R (divide by the stop distance)
  round trip     = 2 x (cost + commission) / R. ASSUMPTION: the exit leg costs what the entry leg does (a stop exit in a
                   falling book is probably worse; the close exit better), so read the round trip as a rough guide.

Checks (PROPOSED thresholds; agree on them BEFORE running, they are arguments so the run records what was used):
  1. median measured half spread <= 1.5 x the model's half spread (3 bp or half a tick, whichever is larger)
  2. median excess entry cost <= 0.05 R
  3. median round-trip cost <= 0.20 R   (what a 5x cost filter caps: stop >= 5 x round-trip cost)
  4. 90th percentile round-trip cost <= 0.33 R   (what a 3x cost filter caps)
A FAIL does not kill the strategy by itself: it says the 3 bp / 1-tick assumption must not be signed as it stands.
Needs >= 100 usable entries, else NOT EVALUABLE. Writes m1b_report.md and .json next to the sample.

Limits (stated in the report too): the first print is not filtered by trade condition (odd lots etc.); the NBBO at the first print is a proxy for the NBBO the broker would see; queue position,
latency and order-type effects are not measured; the sample is only DEV-A entries of the base rules; a few entries without a
quote or tick are listed, not guessed.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

import numpy as np
import pandas as pd

import b_mvb as B
import spread_b as SB

MAX_HALF_SPREAD_RATIO, MAX_MEDIAN_EXCESS_R, MAX_MEDIAN_RT_R, MAX_P90_RT_R = 1.5, 0.05, 0.20, 0.33
MIN_USABLE = 100
MAX_QUOTE_AGE_MS = 5000.0


def stats(x) -> dict:
    x = pd.Series(x, dtype=float).dropna()
    if x.empty:
        return dict(n=0, mean=np.nan, median=np.nan, p75=np.nan, p90=np.nan)
    return dict(n=int(len(x)), mean=float(x.mean()), median=float(x.median()), p75=float(x.quantile(0.75)),
                p90=float(x.quantile(0.90)))


def per_entry(sample: pd.DataFrame, tq: pd.DataFrame, comm: float = 0.0035, half_spread_bp: float = 3.0,
              max_age_ms: float = MAX_QUOTE_AGE_MS) -> tuple[pd.DataFrame, dict]:
    """One row per usable entry with the measured and modelled costs; plus the coverage counts."""
    t = tq.rename(columns={"minute": "entry_t"})[["day", "ticker", "entry_t", "status", "first_print", "bid", "ask",
                                                   "quote_age_ms"]]
    m = sample.merge(t, on=["day", "ticker", "entry_t"], how="left")
    m["status"] = m["status"].fillna("not_fetched")
    ok = (m["status"] == "ok") & m["bid"].notna() & m["ask"].notna() & (m["quote_age_ms"].abs() <= max_age_ms)
    cover = {k: int(v) for k, v in m["status"].value_counts().items()}
    cover["stale_quote"] = int(((m["status"] == "ok") & ~ok).sum())
    u = m[ok].copy()
    side = u["side"].astype(int)
    fill = np.where(side > 0, u["ask"], u["bid"])
    u["measured_cost_ps"] = side * (fill - u["raw_fill_model"])
    u["half_spread_meas_ps"] = (u["ask"] - u["bid"]) / 2
    u["half_spread_meas_bp"] = u["half_spread_meas_ps"] / u["trigger"] * 1e4
    u["half_spread_model_ps"] = np.maximum(0.5 * B.TICK, u["trigger"] * half_spread_bp / 1e4) if half_spread_bp > 0 \
        else 0.0
    u["half_spread_model_bp"] = u["half_spread_model_ps"] / u["trigger"] * 1e4
    u["excess_ps"] = u["measured_cost_ps"] - u["model_cost_ps"]
    u["excess_bp"] = u["excess_ps"] / u["trigger"] * 1e4
    u["excess_R"] = u["excess_ps"] / u["r_ps"]
    u["rt_model_R"] = 2 * (u["model_cost_ps"] + comm) / u["r_ps"]
    u["rt_meas_R"] = 2 * (u["measured_cost_ps"] + comm) / u["r_ps"]
    return u.reset_index(drop=True), cover


def evaluate(u: pd.DataFrame, cover: dict, max_ratio=MAX_HALF_SPREAD_RATIO, max_excess_r=MAX_MEDIAN_EXCESS_R,
             max_rt_median=MAX_MEDIAN_RT_R, max_rt_p90=MAX_P90_RT_R, min_usable=MIN_USABLE) -> dict:
    res = dict(usable=int(len(u)), coverage=cover, thresholds=dict(max_half_spread_ratio=max_ratio,
               max_median_excess_R=max_excess_r, max_median_round_trip_R=max_rt_median, max_p90_round_trip_R=max_rt_p90,
               min_usable=min_usable))
    if len(u) < min_usable:
        res.update(verdict="NOT EVALUABLE", checks={}, note=f"{len(u)} usable entries < {min_usable}")
        return res
    res["half_spread_meas_bp"] = stats(u["half_spread_meas_bp"])
    res["half_spread_model_bp"] = stats(u["half_spread_model_bp"])
    res["measured_cost_bp"] = stats(u["measured_cost_ps"] / u["trigger"] * 1e4)
    res["model_cost_bp"] = stats(u["model_cost_ps"] / u["trigger"] * 1e4)
    res["excess_bp"] = stats(u["excess_bp"])
    res["excess_R"] = stats(u["excess_R"])
    res["rt_meas_R"] = stats(u["rt_meas_R"])
    res["rt_model_R"] = stats(u["rt_model_R"])
    res["share_measured_cost_above_model"] = float((u["excess_ps"] > 0).mean())
    res["share_rt_meas_above_0.20R"] = float((u["rt_meas_R"] > 0.20).mean())
    res["share_rt_meas_above_0.33R"] = float((u["rt_meas_R"] > 0.33).mean())
    res["by_price"] = {lab: stats(u.loc[(u["trigger"] >= lo) & (u["trigger"] < hi), "rt_meas_R"])
                       for lo, hi, lab in SB.BUCKETS}
    res["by_year"] = {y: dict(entries=int(len(g)), median_half_spread_bp=float(g["half_spread_meas_bp"].median()),
                              median_excess_R=float(g["excess_R"].median()), median_rt_R=float(g["rt_meas_R"].median()))
                      for y, g in u.groupby(u["day"].str[:4])}
    ratio = res["half_spread_meas_bp"]["median"] / res["half_spread_model_bp"]["median"]
    checks = {
        f"1. median measured half spread <= {max_ratio:g} x model ({res['half_spread_meas_bp']['median']:.2f} bp vs "
        f"{res['half_spread_model_bp']['median']:.2f} bp, ratio {ratio:.2f})": bool(ratio <= max_ratio),
        f"2. median excess entry cost <= {max_excess_r:g} R ({res['excess_R']['median']:+.3f} R)":
            bool(res["excess_R"]["median"] <= max_excess_r),
        f"3. median round-trip cost <= {max_rt_median:g} R ({res['rt_meas_R']['median']:.3f} R; model "
        f"{res['rt_model_R']['median']:.3f} R)": bool(res["rt_meas_R"]["median"] <= max_rt_median),
        f"4. p90 round-trip cost <= {max_rt_p90:g} R ({res['rt_meas_R']['p90']:.3f} R)":
            bool(res["rt_meas_R"]["p90"] <= max_rt_p90),
    }
    res["checks"] = checks
    res["verdict"] = "ALL CHECKS PASS" if all(checks.values()) else "AT LEAST ONE CHECK FAILS: do not sign the cost assumption as it stands"
    return res


def fmt(x, nd=2):
    return "–" if x is None or (isinstance(x, float) and not np.isfinite(x)) else f"{x:.{nd}f}"


def write(res: dict, md_path: str, json_path: str, sample_path: str) -> None:
    L = ["# M1b: measured entry cost vs the cost model (no P&L in this report)", "",
         f"Sample `{os.path.basename(sample_path)}`: blinded entries of the base rules over DEV-A (no outcome columns). "
         "Fill estimate = the ask at the first print through the trigger (bid for a short).", "",
         f"**Verdict: {res['verdict']}**" + (f" ({res['note']})" if res.get("note") else ""), "",
         f"Usable entries: {res['usable']}. Coverage: {res['coverage']}.", ""]
    if res.get("checks"):
        L += ["| check (PROPOSED thresholds) | pass |", "|---|---|"]
        L += [f"| {c} | {'PASS' if ok else '**FAIL**'} |" for c, ok in res["checks"].items()]
        L += ["", "| quantity | n | mean | median | p75 | p90 |", "|---|---|---|---|---|---|"]
        for key, label in [("half_spread_meas_bp", "measured half spread (bp of trigger)"),
                           ("half_spread_model_bp", "model half spread (bp)"),
                           ("measured_cost_bp", "measured entry cost vs raw fill (bp)"),
                           ("model_cost_bp", "model entry cost (half spread + slippage, bp)"),
                           ("excess_bp", "excess = measured - model (bp)"), ("excess_R", "excess (R)"),
                           ("rt_meas_R", "round trip, measured (R), exit assumed = entry"), ("rt_model_R", "round trip, model (R)")]:
            s = res[key]
            L.append(f"| {label} | {s['n']} | {fmt(s['mean'], 3)} | {fmt(s['median'], 3)} | {fmt(s['p75'], 3)} | {fmt(s['p90'], 3)} |")
        L += ["", f"Share of entries where measured cost > model cost: {100 * res['share_measured_cost_above_model']:.0f}%. "
                  f"Round trip above 0.20 R: {100 * res['share_rt_meas_above_0.20R']:.0f}%; above 0.33 R: "
                  f"{100 * res['share_rt_meas_above_0.33R']:.0f}%.", "",
              "| price | n | median round trip (R) | p90 (R) |", "|---|---|---|---|"]
        L += [f"| {lab} | {s['n']} | {fmt(s['median'], 3)} | {fmt(s['p90'], 3)} |" for lab, s in res["by_price"].items()]
        L += ["", "| year | entries | median half spread (bp) | median excess (R) | median round trip (R) |", "|---|---|---|---|---|"]
        L += [f"| {y} | {v['entries']} | {fmt(v['median_half_spread_bp'])} | {fmt(v['median_excess_R'], 3)} | {fmt(v['median_rt_R'], 3)} |"
              for y, v in res["by_year"].items()]
    L += ["", "## What this does not measure",
          "- The NBBO at the first print through the trigger is a proxy for what a broker order meets: queue position, latency, "
          "order type (stop-market vs stop-limit) and hidden liquidity are not measured. Paper trading cannot measure them either.",
          "- The first print through the trigger is taken from all non-corrected prints (`ticks` drops only cancelled/corrected ones): "
          "odd-lot, out-of-sequence or average-price prints are NOT filtered by condition code, and a broker's stop order reacts to "
          "consolidated last-sale prints only. If the first print is an odd lot, the measured entry may be earlier than a real one.",
          "- The exit leg is assumed to cost what the entry leg does. A stop exit in a fast falling book is likely worse.",
          "- The sample is DEV-A entries of the BASE rules only (long-only, 10% ATR stop). Wider-stop versions have the same entry "
          "cost in $ but a larger R, so their cost in R is smaller: read the R columns with that in mind.",
          "- The thresholds are proposals. Whatever was used is recorded in the JSON next to this file."]
    with open(md_path, "w") as f:
        f.write("\n".join(L) + "\n")
    with open(json_path, "w") as f:
        json.dump(res, f, indent=2, default=float)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--sample", required=True)
    ap.add_argument("--tquotes", default=None, help="default: trigger_quotes.csv next to the sample")
    ap.add_argument("--out", default=None, help="folder for m1b_report.md/.json (default: next to the sample)")
    ap.add_argument("--max-half-spread-ratio", type=float, default=MAX_HALF_SPREAD_RATIO)
    ap.add_argument("--max-median-excess-r", type=float, default=MAX_MEDIAN_EXCESS_R)
    ap.add_argument("--max-median-round-trip-r", type=float, default=MAX_MEDIAN_RT_R)
    ap.add_argument("--max-p90-round-trip-r", type=float, default=MAX_P90_RT_R)
    ap.add_argument("--min-usable", type=int, default=MIN_USABLE, help="fewer usable entries than this = NOT EVALUABLE")
    ap.add_argument("--commission-ps", type=float, default=B.Knobs().commission_ps)
    ap.add_argument("--half-spread-bp", type=float, default=B.Knobs().half_spread_bp)
    a = ap.parse_args(argv)
    sample = pd.read_csv(a.sample, dtype={"ticker": str})
    if (sample["day"] >= B.HOLDOUT_START).any():
        sys.exit("HOLDOUT GUARD: the sample has 2024+ days.")
    forbidden = set(sample.columns) & {"r_net", "r_gross", "ret_net", "exit_px", "exit_t", "exit_reason", "reason", "pnl"}
    if forbidden:
        sys.exit(f"this sample carries outcome columns {sorted(forbidden)}: M1b must be blinded. Rebuild it with m1b_sample.py")
    tq_path = a.tquotes or os.path.join(os.path.dirname(os.path.abspath(a.sample)), "trigger_quotes.csv")
    if not os.path.exists(tq_path):
        sys.exit(f"{tq_path} missing: run `fetch_b_data.py trigger_quotes --trades {a.sample}` first")
    tq = pd.read_csv(tq_path, dtype={"ticker": str})
    u, cover = per_entry(sample, tq, a.commission_ps, a.half_spread_bp)
    res = evaluate(u, cover, a.max_half_spread_ratio, a.max_median_excess_r, a.max_median_round_trip_r,
                   a.max_p90_round_trip_r, a.min_usable)
    out = a.out or os.path.dirname(os.path.abspath(a.sample))
    os.makedirs(out, exist_ok=True)
    write(res, os.path.join(out, "m1b_report.md"), os.path.join(out, "m1b_report.json"), a.sample)
    print(open(os.path.join(out, "m1b_report.md")).read())
    return res


if __name__ == "__main__":
    main()
