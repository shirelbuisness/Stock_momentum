"""bench_b.py builds a market shaped like the real download (opening bars for all, full day for top-RVOL + 30
random + SPY, NYSE sessions only) and measures SPA size on the engine's own difference series."""
import json

import pandas as pd

import b_mvb as B
import bench_b as BB
import nyse_calendar as NC


def test_bench_market_shape_and_spa_size_tool(tmp_path):
    info = BB.make(str(tmp_path), "2015-11-02", "2016-01-29", n_tickers=200, n_full=50, seed=3)
    assert info["days"] == len(NC.trading_days("2015-11-02", "2016-01-29"))      # NYSE sessions, no holidays
    m = pd.read_csv(tmp_path / "minutes" / "minutes_2016-01-04.csv")
    last = m.groupby("ticker")["time"].max()
    assert (last == "15:59").sum() == 51 and (last == "09:44").sum() == 150      # 50 full + SPY; others opening
    v = tmp_path / "v.json"
    v.write_text(json.dumps([{"id": "b", "knobs": {}}, {"id": "l1", "knobs": {"stop_atr": 0.25}},
                             {"id": "f3", "knobs": {"top_n": 10}}]))
    out = B.main(["--daily", str(tmp_path / "daily.csv"), "--minutes", str(tmp_path / "minutes"), "--start",
                  "2016-01-04", "--end", "2016-01-29", "--nulls", "0", "--gate-reps", "30", "--variants", str(v),
                  "--out", str(tmp_path / "runs"), "--trial-log", str(tmp_path / "t.csv")])
    r = BB.spa_size_on_run(out, sims=20, reps=50)
    assert r["K"] == 2 and r["n_days"] == 19 and 0 <= r["rej5"] <= r["rej10"] <= 1 and r["t_df"] > 4
