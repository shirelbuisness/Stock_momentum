"""power_b.py: gate power by simulation. Known-answer and consistency tests (no real data)."""
import json
import os

import numpy as np
import pandas as pd
import pytest

import b_mvb as B
import gate_b as GB
import power_b as P
from synth import make_market


def table(n_days=300, per_day=5, sd=1.0, seed=0, mean=0.0, r_ps=0.5, entry=50.0):
    rng = np.random.default_rng(seed)
    rows = []
    for d in range(n_days):
        for j in range(per_day):
            r = rng.normal(mean, sd)
            rows.append(dict(filled=True, day=f"2019-01-{1 + d:04d}", ticker=f"T{(d * per_day + j) % 50:02d}",
                             entry_t=575 + j, r_net=r, r_gross=r + 0.2, r_ps=r_ps, entry_px=entry,
                             ret_net=r * r_ps / entry, variant="v"))
    return pd.DataFrame(rows)


def test_recentre_sets_mean_and_keeps_cost_and_dollars():
    p = P.prepare(table(seed=1, mean=0.3))
    q = P.recentre(p, 0.08)
    assert q["r_net"].mean() == pytest.approx(0.08)
    assert (q["r_gross"] - q["r_net"]) == pytest.approx(p["r_gross"] - p["r_net"])          # cost per trade unchanged
    delta = 0.08 - p["r_net"].mean()
    assert q["ret_net"] - p["ret_net"] == pytest.approx(delta * 0.5 / 50.0)                   # same dollars on the 1x return


def test_resample_keeps_whole_days_together():
    rows = []
    for d in range(40):
        for j in range(d % 7 + 1):                                            # day d has d%7+1 trades
            rows.append(dict(filled=True, day=f"2019-02-{d + 1:04d}", ticker="X", entry_t=575 + j, r_net=d + j / 1000,
                             r_gross=d + j / 1000, r_ps=1.0, entry_px=10.0, ret_net=0.0))
    q = P.prepare(pd.DataFrame(rows))
    labels = P.day_labels(60)
    out = P.resample(q, labels, np.random.default_rng(3))
    assert out["day"].nunique() == 60 and list(out["day"].unique()) == labels
    for _, g in out.groupby("day"):
        src = int(np.floor(g["r_net"].iloc[0] + 1e-9))
        assert len(g) == src % 7 + 1 and (np.floor(g["r_net"] + 1e-9) == src).all()      # exactly one source day
        assert list(g["r_net"].round(3)) == sorted(g["r_net"].round(3))                  # time order kept


def test_day_labels_are_distinct_sorted_and_inside_the_holdout_window():
    lab = P.day_labels(502)
    assert len(lab) == len(set(lab)) == 502 and lab == sorted(lab)
    assert lab[0] >= P.HOLDOUT_LABEL_START and lab[-1] <= P.HOLDOUT_LABEL_END
    with pytest.raises(ValueError):
        P.day_labels(5000)


def _summary(**kw):
    s = dict(mean_R_net=0.10, t_net=2.5, sharpe_1x=1.2, max_dd_1x=0.10, trades=1500, quarters_pos="7/8",
             pct_pos_months=0.7, mean_R_net_ex_top5_tickers=0.05)
    s.update(kw)
    return s


def test_each_item_fails_alone_with_gate_b_constants():
    ok = P.check_items(_summary(), 0.08)
    assert all(ok.values())
    flips = {"1": dict(mean_R_net=0.0799), "1b": dict(t_net=1.99), "2": dict(sharpe_1x=0.99), "5b": dict(max_dd_1x=0.25),
             "6a": dict(trades=999), "6b": dict(quarters_pos="5/8"), "6c": dict(pct_pos_months=0.59),
             "6d": dict(mean_R_net_ex_top5_tickers=0.0)}
    for name, kw in flips.items():
        c = P.check_items(_summary(**kw), 0.08)
        bad = [k for k, v in c.items() if not v]
        assert bad == [name.rstrip("b") if name == "1b" else name], (name, bad)
    assert not P.check_items(_summary(mean_R_net=0.07), 0.08)["1"] and P.check_items(_summary(mean_R_net=0.07), 0.05)["1"]


def test_check_items_agree_with_gate_b_holdout():
    rng = np.random.default_rng(5)
    for _ in range(40):
        s = _summary(mean_R_net=float(rng.normal(0.08, 0.05)), t_net=float(rng.normal(2, 0.8)),
                     sharpe_1x=float(rng.normal(1, 0.5)), max_dd_1x=float(rng.uniform(0.1, 0.4)),
                     trades=int(rng.integers(700, 1500)), quarters_pos=f"{int(rng.integers(3, 9))}/8",
                     pct_pos_months=float(rng.uniform(0.4, 0.9)),
                     mean_R_net_ex_top5_tickers=float(rng.normal(0.03, 0.05)))
        h = dict(path="x", args=dict(start="2021-01-01", end="2023-12-31", open_holdout=False),
                 summ=pd.DataFrame([dict(id="b", **s)]).set_index("id"), gate={}, base_id="b")
        res = GB.holdout(h, 0.08, 2, rehearse=True)["rows"][0]["checks"]
        mine = P.check_items(s, 0.08)
        for k in P.ITEMS:
            theirs = [v for name, v in res.items() if name.startswith(f"{k}.")]
            assert theirs == [mine[k]], (k, s)


def test_known_answer_t_pass_rate_near_half_at_t_equals_two():
    # iid N(mu,1) trades, 5 per day, 502 days: N = 2510, SE ~ 0.0200, so mu = 0.04 gives t ~ 2.0 -> P(t >= 2) ~ 50%
    res = P.power(table(n_days=400, per_day=5, sd=1.0, seed=2), mus=[0.04], bar=0.0, n_days=502, sims=200, seed=1)
    assert 0.35 <= res["rows"][0]["items"]["1"] <= 0.65
    assert res["rows"][0]["trades_per_day"] == pytest.approx(5.0)


def test_power_rises_with_edge_and_is_reproducible():
    t = table(seed=4)
    a = P.power(t, mus=[0.0, 0.1, 0.3, 1.0], bar=0.08, n_days=300, sims=40, seed=7)
    b = P.power(t, mus=[0.0, 0.1, 0.3, 1.0], bar=0.08, n_days=300, sims=40, seed=7)
    assert a == b
    ys = [r["joint_all"] for r in a["rows"]]
    assert ys == sorted(ys) and ys[0] <= 0.1 and ys[-1] >= 0.95
    assert all(r["joint_core"] >= r["joint_all"] for r in a["rows"])                    # fewer items can only pass more often
    assert P.power(t, mus=[0.1], bar=0.08, n_days=300, sims=40, seed=8)["rows"][0] != a["rows"][1]


def test_cli_end_to_end_and_refusals(tmp_path):
    make_market(str(tmp_path), n_tickers=40, n_days=45, seed=91, momentum=0.1)
    vp = tmp_path / "v.json"
    vp.write_text(json.dumps([{"id": "b", "knobs": {"min_avg_vol": 0, "sides": "both"}}]))
    run = B.main(["--daily", str(tmp_path / "daily.csv"), "--minutes", str(tmp_path / "minutes"), "--start", "2019-01-23",
                  "--end", "2019-12-31", "--nulls", "0", "--gate-reps", "20", "--variants", str(vp), "--no-short-shadow",
                  "--out", str(tmp_path / "runs"), "--trial-log", str(tmp_path / "t.csv")])
    res = P.main(["--run", run, "--bar", "0.08", "--mus", "0,2", "--sims", "20", "--days", "120"])
    assert os.path.exists(os.path.join(run, "power_b.md")) and os.path.exists(os.path.join(run, "power_b.json"))
    assert res["rows"][1]["joint_all"] >= res["rows"][0]["joint_all"]
    assert "upper bound" in open(os.path.join(run, "power_b.md")).read()
    with pytest.raises(SystemExit):                                                   # the bar is a required, restricted choice
        P.main(["--run", run, "--bar", "0.5"])
    cfg = json.load(open(os.path.join(run, "config.json")))
    cfg["args"]["end"] = "2025-12-31"
    json.dump(cfg, open(os.path.join(run, "config.json"), "w"))
    with pytest.raises(SystemExit, match="DEV trade shapes only"):
        P.main(["--run", run, "--bar", "0.08"])
