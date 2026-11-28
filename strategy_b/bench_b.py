#!/usr/bin/env python3
"""
bench_b.py: a synthetic market SHAPED LIKE the real download, for runtime and SPA-size measurements (no real data).

Real download per day (runbook): opening bars 09:30-09:44 for the loose universe (~3,000 names) + full-day bars for
the top-100 RVOL names + 30 random + SPY. This builds the same shape on the NYSE calendar (nyse_calendar.py), so
`b_mvb.py` does the same amount of work per day as on DEV-A: same file sizes, same candidate counts, same specs.

  python bench_b.py make  --out /tmp/bench --start 2015-11-02 --end 2020-12-31 --tickers 3000 --full 130
  python bench_b.py spa   --run runs/<bench run>  [--sims 1000]     # SPA size on the engine's own difference series

Prices are a random walk (no planted edge) with an optional momentum for in-play names; volumes have a U shape and
an "in play" multiplier on ~8% of names per day. Numbers from this market are NOT results; only runtime and the
statistical behaviour of the gate tools are measured with it.
"""
from __future__ import annotations

import argparse
import os
import sys

import numpy as np
import pandas as pd

import nyse_calendar as NC

MINUTES = [f"{h:02d}:{m:02d}" for h in range(9, 16) for m in range(60) if (h, m) >= (9, 30)]   # 390
OPEN15 = MINUTES[:15]


def make(out: str, start: str, end: str, n_tickers: int = 3000, n_full: int = 130, seed: int = 1,
         momentum: float = 0.0, inplay_p: float = 0.08) -> dict:
    rng = np.random.default_rng(seed)
    days = NC.trading_days(start, end)
    tick = np.array([f"S{i:04d}" for i in range(n_tickers)])
    price = rng.uniform(4, 150, n_tickers)
    base_vol = np.exp(rng.uniform(np.log(4e5), np.log(2e7), n_tickers))         # shares/day
    spy = 200.0
    os.makedirs(os.path.join(out, "minutes"), exist_ok=True)
    nmin = len(MINUTES)
    ush = 1 + 3 * np.exp(-np.arange(nmin) / 20) + 1.5 * np.exp(-(nmin - 1 - np.arange(nmin)) / 20)
    ush /= ush.sum()
    daily_parts, rows_written = [], 0
    for day in days:
        mkt = rng.normal(0, 0.009)                                                # common day move
        p0 = price * np.exp(rng.normal(0, 0.012, n_tickers))
        inplay = rng.random(n_tickers) < inplay_p
        mult = np.where(inplay, np.exp(rng.normal(1.8, 0.7, n_tickers)), np.exp(rng.normal(0, 0.25, n_tickers)))
        sig = np.where(inplay, 0.04, 0.02) / np.sqrt(nmin)
        # opening 15 minutes for everyone
        r15 = rng.normal(0, 1, (n_tickers, 15)) * sig[:, None] + mkt / nmin
        c15 = p0[:, None] * np.exp(np.cumsum(r15, axis=1))
        o15 = np.concatenate([p0[:, None], c15[:, :-1]], axis=1)
        w = np.abs(rng.normal(0, 0.5, (n_tickers, 15, 2))) * sig[:, None, None] * c15[:, :, None]
        h15 = np.maximum(o15, c15) + w[:, :, 0]
        l15 = np.minimum(o15, c15) - w[:, :, 1]
        v15 = base_vol[:, None] * ush[None, :15] * rng.lognormal(0, 0.3, (n_tickers, 15))
        v15[:, :5] *= mult[:, None]
        # full day for the top-(n_full - 30) by opening volume ratio + 30 random (the downloader's rule)
        rv = v15[:, :5].sum(1) / (base_vol * ush[:5].sum())
        top = np.argsort(-rv)[: n_full - 30]
        rest = np.setdiff1d(np.arange(n_tickers), top)
        full = np.concatenate([top, rng.choice(rest, 30, replace=False)])
        frames = []
        is_full = np.zeros(n_tickers, bool)
        is_full[full] = True
        opn = ~is_full
        k = int(opn.sum())
        frames.append(pd.DataFrame(dict(
            ticker=np.repeat(tick[opn], 15), time=np.tile(OPEN15, k), o=o15[opn].ravel().round(2),
            h=h15[opn].ravel().round(2), l=l15[opn].ravel().round(2), c=c15[opn].ravel().round(2),
            v=np.maximum(1, v15[opn].ravel().round()).astype(np.int64))))
        # the rest of the day for full-day names (continuing from minute 15)
        nf = len(full)
        rr = rng.normal(0, 1, (nf, nmin - 15)) * sig[full, None] + mkt / nmin
        if momentum:
            d1 = np.sign(c15[full, 4] - o15[full, 0])
            rr += (inplay[full] * d1)[:, None] * momentum * sig[full, None]
        cR = c15[full, -1][:, None] * np.exp(np.cumsum(rr, axis=1))
        oR = np.concatenate([c15[full, -1][:, None], cR[:, :-1]], axis=1)
        wR = np.abs(rng.normal(0, 0.5, (nf, nmin - 15, 2))) * sig[full, None, None] * cR[:, :, None]
        hR, lR = np.maximum(oR, cR) + wR[:, :, 0], np.minimum(oR, cR) - wR[:, :, 1]
        vR = base_vol[full, None] * ush[None, 15:] * rng.lognormal(0, 0.3, (nf, nmin - 15))
        O = np.concatenate([o15[full], oR], 1)
        H = np.concatenate([h15[full], hR], 1)
        Lo = np.concatenate([l15[full], lR], 1)
        Cl = np.concatenate([c15[full], cR], 1)
        V = np.concatenate([v15[full], vR], 1)
        frames.append(pd.DataFrame(dict(
            ticker=np.repeat(tick[full], nmin), time=np.tile(MINUTES, nf), o=O.ravel().round(2), h=H.ravel().round(2),
            l=Lo.ravel().round(2), c=Cl.ravel().round(2), v=np.maximum(1, V.ravel().round()).astype(np.int64))))
        # SPY full day
        rs = rng.normal(0, 0.009 / np.sqrt(nmin), nmin) + mkt / nmin
        sc = spy * np.exp(np.cumsum(rs))
        so = np.concatenate([[spy], sc[:-1]])
        frames.append(pd.DataFrame(dict(ticker="SPY", time=MINUTES, o=so.round(2), h=(np.maximum(so, sc) + 0.02).round(2),
                                        l=(np.minimum(so, sc) - 0.02).round(2), c=sc.round(2), v=10**6)))
        m = pd.concat(frames, ignore_index=True)
        m.to_csv(os.path.join(out, "minutes", f"minutes_{day}.csv"), index=False)
        rows_written += len(m)
        # daily bars: full-day names from their bars; others from the opening + a daily close
        close = p0 * np.exp(rng.normal(0, 0.02, n_tickers) + mkt)
        close[full] = Cl[:, -1]
        hi = np.maximum(h15.max(1), np.maximum(p0, close) * (1 + np.abs(rng.normal(0, 0.005, n_tickers))))
        lo = np.minimum(l15.min(1), np.minimum(p0, close) * (1 - np.abs(rng.normal(0, 0.005, n_tickers))))
        hi[full], lo[full] = H.max(1), Lo.min(1)
        vol = base_vol * rng.lognormal(0, 0.3, n_tickers) * np.where(inplay, mult ** 0.5, 1.0)
        daily_parts.append(pd.DataFrame(dict(ticker=tick, date=day, open=p0.round(2), high=hi.round(2), low=lo.round(2),
                                             close=close.round(2), volume=vol.round().astype(np.int64), split_factor=1.0)))
        daily_parts.append(pd.DataFrame(dict(ticker=["SPY"], date=[day], open=[round(spy, 2)], high=[round(max(sc.max(), spy), 2)],
                                             low=[round(min(sc.min(), spy), 2)], close=[round(sc[-1], 2)], volume=[10**8],
                                             split_factor=[1.0])))
        price, spy = close, sc[-1]
    pd.concat(daily_parts, ignore_index=True).to_csv(os.path.join(out, "daily.csv"), index=False)
    return dict(days=len(days), minute_rows=rows_written, tickers=n_tickers, full_per_day=n_full)


def spa_size_on_run(run: str, sims: int = 1000, reps: int = 300, block: float = 10.0, seed: int = 0) -> dict:
    """SPA size on the ENGINE's own version-minus-base daily net-R series: demean every column (H0 holds exactly)
    and keep tails, cross-correlation and autocorrelation by resampling ROWS in stationary blocks."""
    import b_mvb as B
    import gate_stats as G
    import json
    cfg = json.load(open(os.path.join(run, "config.json")))
    ids = [v["id"] for v in cfg["variants"]]
    tr = pd.read_csv(os.path.join(run, "trades.csv"), dtype={"ticker": str})
    mfiles = B.minute_files(cfg["args"]["minutes"])
    all_days = sorted(d for d in mfiles if cfg["args"]["start"] <= d <= cfg["args"]["end"])
    dR = {v: B.daily_R(tr[tr["variant"] == v], all_days).to_numpy() for v in ids}
    D = np.column_stack([dR[v] - dR[ids[0]] for v in ids[1:]])
    D0 = D - D.mean(axis=0)
    n = len(D0)
    rng = np.random.default_rng(seed)
    real = G.spa_test(D, reps=1000, mean_block=block, seed=seed)
    ps = []
    for s in range(sims):
        idx = G.stationary_bootstrap_indices(n, 1, block, rng)[0]
        ps.append(G.spa_test(D0[idx], reps=reps, mean_block=block, seed=s)["spa_p"])
    ps = np.array(ps)
    return dict(n_days=n, K=D.shape[1], sims=sims, reps=reps, rej5=float((ps < 0.05).mean()),
                rej10=float((ps < 0.10).mean()), spa_p_actual=real["spa_p"],
                col_corr_median=float(np.median(np.corrcoef(D0.T)[np.triu_indices(D.shape[1], 1)])))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    m = sub.add_parser("make")
    m.add_argument("--out", required=True)
    m.add_argument("--start", default="2015-11-02")
    m.add_argument("--end", default="2020-12-31")
    m.add_argument("--tickers", type=int, default=3000)
    m.add_argument("--full", type=int, default=130)
    m.add_argument("--seed", type=int, default=1)
    m.add_argument("--momentum", type=float, default=0.0)
    s = sub.add_parser("spa")
    s.add_argument("--run", required=True)
    s.add_argument("--sims", type=int, default=1000)
    s.add_argument("--reps", type=int, default=300)
    a = ap.parse_args()
    if a.cmd == "make":
        if a.end >= "2024-01-01":
            sys.exit("bench market stays inside DEV dates")
        print(make(a.out, a.start, a.end, a.tickers, a.full, a.seed, a.momentum))
    else:
        print(spa_size_on_run(a.run, a.sims, a.reps))
