"""m1b_overlap.py: IEX vs SIP selection overlap against the fake Alpaca (the fake can scale IEX volume per name and day)."""
import hashlib
import os
import shutil

import numpy as np
import pandas as pd
import pytest

import b_mvb as B
import fetch_b_data as F
import m1b_overlap as O
import paper_gate_b as PG
from fake_alpaca import FakeAlpaca
from synth import make_market


def _client(fake):
    return F.Client(key="k", secret="s", transport=fake, max_per_min=10**9, sleep=lambda s: None)


@pytest.fixture(scope="module")
def setup(tmp_path_factory):
    mkt = str(tmp_path_factory.mktemp("mkt"))
    make_market(mkt, n_tickers=40, n_days=45, seed=31, momentum=0.1, start="2019-01-02")
    data = str(tmp_path_factory.mktemp("data"))
    c = _client(FakeAlpaca(mkt))
    F.main(["assets", "--data", data], client=c)
    F.main(["daily", "--data", data, "--start", "2018-12-01", "--end", "2019-02-25"], client=c)
    F.main(["opening", "--data", data, "--start", "2018-12-01", "--end", "2019-02-25"], client=c)
    return mkt, data


def noisy(sigma, base=0.03):
    """IEX share of SIP volume: lognormal around `base`, fixed per (ticker, day), so SIP and IEX rankings can differ."""
    def share(ticker, day):
        z = np.random.default_rng(int(hashlib.md5(f"{ticker}{day}".encode()).hexdigest()[:8], 16)).normal()
        return base * float(np.exp(sigma * z - sigma ** 2 / 2))
    return share


def run(setup, tmp_path, iex_volume, days=8, **kw):
    mkt, data = setup
    for d in os.listdir(data):                                    # the IEX baseline cache is keyed on (day, ticker) only:
        if d.startswith("minutes_iex_opening"):                  # clear it so each scenario builds its own baseline
            shutil.rmtree(os.path.join(data, d))
    fake = FakeAlpaca(mkt, iex_volume=iex_volume)
    args = ["--data", data, "--start", "2019-01-23", "--end", "2019-02-25", "--days", str(days), "--min-days", "5",
            "--out", str(tmp_path)]
    for k, v in kw.items():
        args += [f"--{k.replace('_', '-')}", str(v)]
    return O.main(args, client=_client(fake)), fake


def test_sample_days_is_seeded_stratified_and_needs_history(setup):
    _, data = setup
    a = O.sample_days(data, "2016-01-01", "2020-12-31", 5, 7)
    assert a == O.sample_days(data, "2016-01-01", "2020-12-31", 5, 7) and a == sorted(a) and 0 < len(a) <= 5
    allsess = F.trading_days(data)
    assert all(allsess.index(d) >= O.WARMUP_SESSIONS for d in a)                    # enough sessions before for the baseline
    assert O.sample_days(data, "2030-01-01", "2030-12-31", 5, 7) == []


def test_uniform_iex_share_gives_the_same_selection(setup, tmp_path):
    res, fake = run(setup, tmp_path, {})                                              # no scaling at all: IEX == SIP
    assert res["days_usable"] >= 5 and res["mean"] == pytest.approx(1.0) and res["worst"] == pytest.approx(1.0)
    assert res["verdict"] == "BOTH CHECKS PASS"
    assert {p for p, _ in fake.requests} <= {"/v2/stocks/bars", "/v1/corporate-actions"}          # market data only


def test_a_uniform_but_small_iex_share_also_matches_with_an_iex_baseline(setup, tmp_path):
    names = [f"T{i:03d}" for i in range(40)] + ["SPY"]
    res, _ = run(setup, tmp_path, {t: 0.03 for t in names})
    assert res["mean"] == pytest.approx(1.0)                                            # the baseline is IEX too: shares cancel


def test_a_noisy_iex_share_fails_the_check_and_overlap_falls_with_the_noise(setup, tmp_path):
    lo, _ = run(setup, tmp_path / "lo", noisy(0.2))
    hi, _ = run(setup, tmp_path / "hi", noisy(1.5))
    assert hi["mean"] < lo["mean"] <= 1.0
    assert hi["mean"] < O.MIN_MEAN and hi["verdict"].startswith("AT LEAST ONE CHECK FAILS")
    assert (tmp_path / "hi" / "m1b_overlap.md").exists() and (tmp_path / "hi" / "m1b_overlap_days.csv").exists()


def test_overlap_numbers_equal_the_paper_gates_own_function(setup, tmp_path):
    run(setup, tmp_path, noisy(0.8))
    sel = pd.read_csv(tmp_path / "m1b_overlap_selections.csv", dtype={"ticker": str})
    iex, sip = sel[sel["feed"] == "iex"], sel[sel["feed"] == "sip"]
    pg = PG.selection_overlap(iex, sip)                        # live = IEX, backtest = SIP: the gate's own overlap measure
    t = O.overlap_table(sel)
    assert pg["days"] == len(t) and pg["mean"] == pytest.approx(t["overlap"].mean()) and pg["worst"] == pytest.approx(t["overlap"].min())


def test_not_evaluable_with_too_few_days_and_refuses_the_holdout(setup, tmp_path):
    mkt, data = setup
    res = O.evaluate(pd.DataFrame(dict(day=["2019-02-20"], sip_n=[5], iex_n=[5], common=[5], overlap=[1.0])), 1)
    assert res["verdict"] == "NOT EVALUABLE" and res["checks"] == {}
    with pytest.raises(SystemExit, match="HOLDOUT"):
        O.main(["--data", data, "--end", "2024-01-02", "--out", str(tmp_path)], client=_client(FakeAlpaca(mkt)))
