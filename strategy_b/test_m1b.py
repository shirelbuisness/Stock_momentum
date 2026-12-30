"""M1b cost measurement: blinded sampler, trigger-quote stage, report. All offline (fake Alpaca, synthetic market)."""
import json
import os

import numpy as np
import pandas as pd
import pytest

import b_mvb as B
import fetch_b_data as F
import m1b_report as R
import m1b_sample as M
from fake_alpaca import FakeAlpaca
from synth import make_market


# ------------------------------------------------------------------ the two small downloader helpers
def test_first_print_through_is_one_tick_through_and_mirrors_for_shorts():
    assert F.first_print_through([10.00, 10.005, 10.009, 10.01, 10.02], 1, 10.00) == 3       # >= trigger + 1 tick
    assert F.first_print_through([10.00, 10.009], 1, 10.00) is None                           # touching is not enough
    assert F.first_print_through([10.00, 9.995, 9.99], -1, 10.00) == 2                        # <= trigger - 1 tick
    assert F.first_print_through([], 1, 10.0) is None


def test_prevailing_quote_is_the_last_two_sided_quote_at_or_before_the_print():
    ts = pd.Timestamp("2019-02-20T14:35:12.500Z")
    qs = [dict(t="2019-02-20T14:35:09.000Z", bp=10.0, ap=10.02),
          dict(t="2019-02-20T14:35:11.000Z", bp=10.0, ap=10.0),            # locked: dropped
          dict(t="2019-02-20T14:35:11.500Z", bp=0.0, ap=10.03),            # one-sided: dropped
          dict(t="2019-02-20T14:35:12.000Z", bp=10.01, ap=10.04),          # <- the one
          dict(t="2019-02-20T14:35:12.900000000Z", bp=10.02, ap=10.05)]    # after the print
    q = F.prevailing_quote(qs, ts)
    assert (q["bid"], q["ask"]) == (10.01, 10.04) and q["age_ms"] == pytest.approx(500.0) and q["n_quotes"] == 3
    after = F.prevailing_quote([dict(t="2019-02-20T14:35:13.000Z", bp=10.0, ap=10.03)], ts)
    assert after["age_ms"] == pytest.approx(-500.0)                       # only a later quote exists: flagged by a negative age
    assert F.prevailing_quote([dict(t="2019-02-20T14:35:09.000Z", bp=0, ap=10.0)], ts) is None


# ------------------------------------------------------------------ the blinded sampler
def test_stratified_sample_is_seeded_balanced_and_capped():
    rows = [dict(day=f"{y}-03-{d:02d}", ticker=f"T{d}", r=0) for y, k in [(2016, 40), (2017, 5), (2018, 40), (2019, 40), (2020, 40)]
            for d in range(1, k % 28 + 2)]
    tr = pd.DataFrame(rows)
    a, b = M.stratified(tr, 50, 7), M.stratified(tr, 50, 7)
    pd.testing.assert_frame_equal(a, b)
    assert len(a) <= 50 and set(a["day"].str[:4]) == {"2016", "2017", "2018", "2019", "2020"}
    assert (a.groupby(a["day"].str[:4]).size() <= 10).all()


@pytest.fixture(scope="module")
def market(tmp_path_factory):
    d = str(tmp_path_factory.mktemp("m1b"))
    make_market(d, n_tickers=40, n_days=45, seed=31, momentum=0.1, start="2019-01-02")
    return d


def test_sampler_is_blinded_silent_untracked_and_matches_the_model_cost(market, tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)                                  # any stray runs/ or experiments/ would appear here
    s = M.build(market, "2019-01-23", "2019-12-31", 30, 7)
    assert capsys.readouterr().out == ""                         # nothing printed: no performance line reaches the reader
    assert list(s.columns) == M.SAMPLE_COLS and not (set(s.columns) & M.OUTCOME_COLUMNS)
    assert os.listdir(tmp_path) == []                            # no runs/ folder, no experiments/trials.csv
    assert len(s) == 30 and s["model_cost_ps"].min() >= 0 and (s["side"] == 1).all()
    # model cost per share = half spread + slippage at the trigger (same formula as simulate_trade)
    k = B.Knobs()
    hs = np.maximum(0.5 * B.TICK, s["trigger"] * k.half_spread_bp / 1e4)
    kk = np.maximum(k.slip_ticks * B.TICK, s["trigger"] * k.slip_bp / 1e4)
    assert s["model_cost_ps"].to_numpy() == pytest.approx((hs + kk).to_numpy(), abs=1e-9)
    assert (s["raw_fill_model"] >= s["trigger"] - 1e-12).all()
    assert s["r_ps"].to_numpy() == pytest.approx((0.10 * s["atr14"]).to_numpy())


def test_sampler_refuses_the_holdout(market):
    with pytest.raises(SystemExit, match="HOLDOUT GUARD"):
        M.build(market, "2019-01-23", "2024-01-01", 30, 7)


# ------------------------------------------------------------------ the quote stage end to end (fake Alpaca)
def _client(fake):
    return F.Client(key="k", secret="s", transport=fake, max_per_min=10**9, sleep=lambda s: None)


def test_ticks_then_trigger_quotes_then_report_end_to_end(market, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    s = M.build(market, "2019-01-23", "2019-12-31", 40, 7)
    sample = tmp_path / "m1b_sample.csv"
    s.to_csv(sample, index=False)
    data = str(tmp_path)
    fake = FakeAlpaca(market, spread_bp={t: 8.0 for t in s["ticker"].unique()})            # a full spread of 8 bp: half = 4 bp
    c = _client(fake)
    F.main(["ticks", "--data", data, "--trades", str(sample)], client=c)
    F.main(["trigger_quotes", "--data", data, "--trades", str(sample)], client=c)
    tq = pd.read_csv(tmp_path / "trigger_quotes.csv", dtype={"ticker": str})
    assert len(tq) == len(s) and (tq["status"] == "ok").mean() > 0.9
    ok = tq[tq["status"] == "ok"]
    assert (ok["ask"] > ok["bid"]).all() and (ok["quote_age_ms"] >= 0).all()
    half_bp = ((ok["ask"] - ok["bid"]) / 2 / ((ok["ask"] + ok["bid"]) / 2) * 1e4)
    assert half_bp.median() == pytest.approx(4.0, abs=0.01)                               # the fake's spread comes back out
    assert {p for p, _ in fake.requests} <= {"/v2/stocks/trades", "/v2/stocks/quotes"}    # market data only
    # resumable: a second run asks for nothing new
    n_req = len(fake.requests)
    F.main(["trigger_quotes", "--data", data, "--trades", str(sample)], client=c)
    assert len(fake.requests) == n_req and len(pd.read_csv(tmp_path / "trigger_quotes.csv")) == len(s)
    # the report, with a small minimum so 40 entries are evaluable
    res = R.main(["--sample", str(sample), "--min-usable", "10"])
    assert res["usable"] >= 30 and res["half_spread_meas_bp"]["median"] == pytest.approx(4.0, abs=0.05)
    assert res["half_spread_model_bp"]["median"] >= 3.0                                  # model: max(half tick, 3 bp)
    md = (tmp_path / "m1b_report.md").read_text()
    assert "no P&L" in md and "does not measure" in md and (tmp_path / "m1b_report.json").exists()


def test_trigger_quotes_needs_ticks_and_refuses_the_holdout(tmp_path):
    s = pd.DataFrame(dict(day=["2019-02-20"], ticker=["T001"], entry_t=[575], side=[1], trigger=[10.0]))
    p = tmp_path / "s.csv"
    s.to_csv(p, index=False)
    with pytest.raises(SystemExit, match="ticks"):
        F.stage_trigger_quotes(None, str(tmp_path), str(p))
    s["day"] = "2024-01-03"
    s.to_csv(p, index=False)
    with pytest.raises(SystemExit, match="HOLDOUT"):
        F.stage_trigger_quotes(None, str(tmp_path), str(p))


# ------------------------------------------------------------------ the report's arithmetic, worked by hand
def _hand_tables():
    sample = pd.DataFrame([
        # A: long, trigger 50.00, model cost 0.025 (= half spread 0.015 + k 0.01), stop distance 0.50
        dict(day="2019-02-20", ticker="A", side=1, entry_t=575, trigger=50.0, raw_fill_model=50.0, model_cost_ps=0.025, r_ps=0.5),
        # B: short, trigger 20.00, model cost 0.02, stop distance 0.10
        dict(day="2019-02-21", ticker="B", side=-1, entry_t=576, trigger=20.0, raw_fill_model=20.0, model_cost_ps=0.02, r_ps=0.1),
        dict(day="2019-02-22", ticker="C", side=1, entry_t=577, trigger=30.0, raw_fill_model=30.0, model_cost_ps=0.02, r_ps=0.3),
        dict(day="2019-02-25", ticker="D", side=1, entry_t=578, trigger=30.0, raw_fill_model=30.0, model_cost_ps=0.02, r_ps=0.3)])
    tq = pd.DataFrame([
        dict(day="2019-02-20", ticker="A", minute=575, status="ok", first_print=50.01, bid=50.01, ask=50.03, quote_age_ms=200.0),
        dict(day="2019-02-21", ticker="B", minute=576, status="ok", first_print=19.99, bid=19.97, ask=19.99, quote_age_ms=50.0),
        dict(day="2019-02-22", ticker="C", minute=577, status="ok", first_print=30.01, bid=30.0, ask=30.02, quote_age_ms=9000.0),   # stale
        dict(day="2019-02-25", ticker="D", minute=578, status="no_trigger_print", first_print=np.nan, bid=np.nan, ask=np.nan,
             quote_age_ms=np.nan)])
    return sample, tq


def test_report_arithmetic_by_hand():
    sample, tq = _hand_tables()
    u, cover = R.per_entry(sample, tq, comm=0.0035, half_spread_bp=3.0)
    assert cover == {"ok": 3, "no_trigger_print": 1, "stale_quote": 1} and len(u) == 2
    a, b = u.iloc[0], u.iloc[1]
    # A: fill = ask 50.03, cost 0.03 vs model 0.025 -> excess 0.005 = 0.01 R; half spread 0.01 = 2.0 bp (model 3 bp = 0.015)
    assert a["measured_cost_ps"] == pytest.approx(0.03) and a["excess_ps"] == pytest.approx(0.005)
    assert a["excess_R"] == pytest.approx(0.01) and a["half_spread_meas_bp"] == pytest.approx(2.0)
    assert a["half_spread_model_bp"] == pytest.approx(3.0)
    assert a["rt_meas_R"] == pytest.approx(2 * (0.03 + 0.0035) / 0.5) and a["rt_model_R"] == pytest.approx(2 * (0.025 + 0.0035) / 0.5)
    # B (short): fill = bid 19.97, cost = -(19.97 - 20.00) = 0.03 vs 0.02 -> excess 0.01 = 0.10 R; half spread 0.01 = 5.0 bp
    assert b["measured_cost_ps"] == pytest.approx(0.03) and b["excess_R"] == pytest.approx(0.10)
    assert b["half_spread_meas_bp"] == pytest.approx(5.0) and b["rt_meas_R"] == pytest.approx(2 * 0.0335 / 0.1)
    res = R.evaluate(u, cover, min_usable=1)
    assert res["half_spread_meas_bp"]["median"] == pytest.approx(3.5)                  # (2.0 + 5.0) / 2
    assert res["excess_R"]["median"] == pytest.approx(0.055)
    assert list(res["checks"].values()) == [True, False, False, False]                  # ratio 3.5/3.0 = 1.17 ok; the rest fail
    assert res["verdict"].startswith("AT LEAST ONE CHECK FAILS")
    assert R.evaluate(u, cover)["verdict"] == "NOT EVALUABLE"                           # 2 < 100 usable entries


def test_report_refuses_an_unblinded_sample_and_a_holdout_sample(tmp_path):
    sample, tq = _hand_tables()
    tq.to_csv(tmp_path / "trigger_quotes.csv", index=False)
    bad = sample.assign(r_net=1.0)
    bad.to_csv(tmp_path / "bad.csv", index=False)
    with pytest.raises(SystemExit, match="blinded"):
        R.main(["--sample", str(tmp_path / "bad.csv")])
    late = sample.assign(day="2024-02-01")
    late.to_csv(tmp_path / "late.csv", index=False)
    with pytest.raises(SystemExit, match="HOLDOUT"):
        R.main(["--sample", str(tmp_path / "late.csv")])
