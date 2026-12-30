"""Independent cross-checks of the gate statistics: plain-Python reference implementations written from the papers /
textbook formulas (not copied from the code), hand-worked known answers, Monte Carlo calibration under the null, and
monotonicity of the holdout pass gate. A bug that two copies of the same idea would share is what these are for."""
import itertools
import math
from statistics import NormalDist

import numpy as np
import pandas as pd
import pytest

import b_mvb as B
import gate_b as GB
import gate_stats as G

N01 = NormalDist()


# ------------------------------------------------------------------ Holm
def test_holm_known_answer_by_hand():
    # p = [0.01, 0.04, 0.03, 0.005], m = 4: sorted 0.005, 0.01, 0.03, 0.04 -> x4, x3, x2, x1 = 0.02, 0.03, 0.06, 0.04
    # running max -> 0.02, 0.03, 0.06, 0.06; back in the original order: [0.03, 0.06, 0.06, 0.02]
    assert B.holm([0.01, 0.04, 0.03, 0.005]) == pytest.approx([0.03, 0.06, 0.06, 0.02])


def test_holm_properties_and_nan_handling():
    rng = np.random.default_rng(1)
    for _ in range(300):
        m = int(rng.integers(1, 15))
        p = [float(x) for x in rng.uniform(0, 1, m) ** 2]
        adj = B.holm(p)
        assert all(a >= b - 1e-15 for a, b in zip(adj, p)) and all(a <= 1.0 for a in adj)
        assert all(a <= min(1.0, m * b) + 1e-12 for a, b in zip(adj, p))              # never worse than Bonferroni
        order = sorted(range(m), key=lambda i: p[i])
        assert all(adj[order[k]] <= adj[order[k + 1]] + 1e-15 for k in range(m - 1))     # monotone in the p order
    adj = B.holm([0.01, float("nan"), 0.02])                                           # NaN stays NaN and is not counted in m
    assert np.isnan(adj[1]) and adj[0] == pytest.approx(0.02) and adj[2] == pytest.approx(0.02)


def test_holm_controls_the_family_wise_error_rate_under_the_null():
    rng = np.random.default_rng(2)
    m, sims, alpha = 14, 20000, 0.05
    hits = sum(min(B.holm(list(rng.uniform(0, 1, m)))) < alpha for _ in range(sims)) / sims
    assert hits <= alpha + 0.006                                                         # exact value for independent p: 4.9%
    assert hits >= 0.035                                                                  # and it is not wildly conservative


# ------------------------------------------------------------------ DSR
def dsr_reference(x, n_trials, var_sr):
    """Bailey & Lopez de Prado (2014), plain loops: PSR against the expected maximum Sharpe of n_trials null trials."""
    T = len(x)
    m = sum(x) / T
    sd = math.sqrt(sum((v - m) ** 2 for v in x) / (T - 1))
    sr = m / sd
    m2 = sum((v - m) ** 2 for v in x) / T
    g1 = (sum((v - m) ** 3 for v in x) / T) / m2 ** 1.5
    skew = math.sqrt(T * (T - 1)) / (T - 2) * g1                                    # sample skewness (bias-corrected)
    g2 = (sum((v - m) ** 4 for v in x) / T) / m2 ** 2 - 3
    exkurt = ((T + 1) * g2 + 6) * (T - 1) / ((T - 2) * (T - 3))                      # sample excess kurtosis (bias-corrected)
    kurt = exkurt + 3
    gam = 0.5772156649015329
    sr0 = 0.0 if n_trials <= 1 or var_sr <= 0 else math.sqrt(var_sr) * (
        (1 - gam) * N01.inv_cdf(1 - 1 / n_trials) + gam * N01.inv_cdf(1 - 1 / (n_trials * math.e)))
    return N01.cdf((sr - sr0) * math.sqrt(T - 1) / math.sqrt(1 - skew * sr + (kurt - 1) / 4 * sr ** 2))


def test_dsr_matches_an_independent_implementation_including_skew_and_kurtosis():
    rng = np.random.default_rng(3)
    for T, df in [(250, 100), (500, 5), (1000, 3.5), (120, 8)]:
        x = rng.standard_t(df, T) * 0.01 + 0.0005 + 0.01 * (rng.random(T) < 0.03) * rng.exponential(1, T)   # fat tails + skew
        for n, v in [(1, 0.01), (10, 0.002), (200, 0.001)]:
            got = G.deflated_sharpe(x, n, v)["dsr"]
            assert got == pytest.approx(dsr_reference(list(x), n, v), abs=1e-9), (T, df, n)


def test_dsr_deflates_the_best_of_many_null_strategies():
    """N = 50 strategies of pure noise: the best one looks great by the naive test, and the DSR (told N and the spread of the
    trials' Sharpes) almost never passes 0.95. This is the property the whole gate exists for."""
    rng = np.random.default_rng(4)
    N, T, reps = 50, 500, 300
    naive = deflated = 0
    for _ in range(reps):
        X = rng.normal(0, 0.01, (N, T))
        srs = X.mean(axis=1) / X.std(axis=1, ddof=1)
        best = int(np.argmax(srs))
        var_sr = float(np.var(srs, ddof=1))
        naive += G.deflated_sharpe(X[best], 1, var_sr)["dsr"] >= 0.95                  # N = 1: no deflation = plain PSR vs 0
        deflated += G.deflated_sharpe(X[best], N, var_sr)["dsr"] >= 0.95
    assert naive / reps >= 0.80                                                          # the naive test is fooled most of the time
    assert deflated / reps <= 0.10                                                       # the DSR is not (nominally ~5%)


# ------------------------------------------------------------------ PBO (CSCV)
def pbo_reference(M, S):
    """Naive CSCV: every way to put S/2 of S contiguous blocks in-sample; the in-sample Sharpe winner's out-of-sample rank."""
    T, N = M.shape
    blocks = np.array_split(np.arange(T), S)
    sharpe = lambda rows: M[rows].mean(axis=0) / M[rows].std(axis=0, ddof=1)        # noqa: E731
    below = 0
    total = 0
    for combo in itertools.combinations(range(S), S // 2):
        ins = np.concatenate([blocks[i] for i in combo])
        oos = np.concatenate([blocks[i] for i in range(S) if i not in combo])
        win = int(np.argmax(sharpe(ins)))
        so = sharpe(oos)
        rank = 1 + int((so < so[win]).sum())                                         # 1 = worst ... N = best (no ties: continuous data)
        w = rank / (N + 1)
        below += math.log(w / (1 - w)) <= 0
        total += 1
    return below / total, total


def test_pbo_matches_a_naive_cscv_loop():
    rng = np.random.default_rng(5)
    for S in (4, 6, 8):
        for _ in range(4):
            M = rng.normal(0, 1, (160, 6)) + rng.normal(0, 0.05, 6)                  # 6 candidate versions, small true differences
            ref, total = pbo_reference(M, S)
            got = G.pbo_cscv(M, n_blocks=S)
            assert got["splits"] == total == math.comb(S, S // 2)
            assert got["pbo"] == pytest.approx(ref, abs=1e-12)


# ------------------------------------------------------------------ SPA
def test_spa_is_invariant_to_column_order_and_robust_to_a_clearly_bad_version():
    rng = np.random.default_rng(6)
    d = rng.normal(0, 1, (400, 5))
    base = G.spa_test(d, reps=300, seed=3)["spa_p"]
    perm = G.spa_test(d[:, [3, 0, 4, 1, 2]], reps=300, seed=3)["spa_p"]
    assert perm == pytest.approx(base, abs=1e-12)                                       # same bootstrap draws, max over columns
    worse = np.column_stack([d, rng.normal(-3, 1, 400)])                                 # a version that is clearly WORSE than base
    assert abs(G.spa_test(worse, reps=300, seed=3)["spa_p"] - base) < 0.06              # recentring: it must not inflate the null
    better = d.copy()
    better[:, 2] += 0.25
    assert G.spa_test(better, reps=300, seed=3)["spa_p"] < base                          # more edge, smaller p
    assert G.spa_test(np.full((200, 3), -0.1) + rng.normal(0, 0.01, (200, 3)), reps=200, seed=1)["spa_p"] > 0.9   # all worse than base


# ------------------------------------------------------------------ the holdout pass gate: monotone and fail-closed
def _summary(rng):
    return dict(mean_R_net=float(rng.normal(0.08, 0.06)), t_net=float(rng.normal(2, 1.0)), sharpe_1x=float(rng.normal(1, 0.6)),
                max_dd_1x=float(rng.uniform(0.05, 0.4)), trades=int(rng.integers(500, 2000)),
                quarters_pos=f"{int(rng.integers(2, 9))}/8", pct_pos_months=float(rng.uniform(0.3, 0.9)),
                mean_R_net_ex_top5_tickers=float(rng.normal(0.03, 0.06)), dsr=float(rng.uniform(0.5, 1)),
                mean_R_net_2x_slip=float(rng.normal(0.02, 0.05)), breakeven_ticks=float(rng.uniform(0, 4)),
                profit_factor=1.5)


IMPROVE = dict(mean_R_net=lambda v: v + 0.2, t_net=lambda v: v + 2, sharpe_1x=lambda v: v + 1, max_dd_1x=lambda v: max(0.0, v - 0.1),
               trades=lambda v: v + 1000, quarters_pos=lambda v: "8/8", pct_pos_months=lambda v: min(0.99, v + 0.3),
               mean_R_net_ex_top5_tickers=lambda v: v + 0.2, dsr=lambda v: min(1.0, v + 0.2),
               mean_R_net_2x_slip=lambda v: v + 0.3, breakeven_ticks=lambda v: v + 2)


def _checks(s, bar=0.08, be=2):
    h = dict(path="x", args=dict(start="2021-01-01", end="2023-12-31", open_holdout=False),
             summ=pd.DataFrame([dict(id="b", **s)]).set_index("id"), gate={}, base_id="b")
    raw = GB.holdout(h, bar, be, rehearse=True)["rows"][0]["checks"]
    return {name.split(" (")[0]: ok for name, ok in raw.items()}            # the label without the embedded numbers


def test_improving_any_metric_never_turns_a_passed_check_into_a_failure():
    rng = np.random.default_rng(7)
    for _ in range(80):
        s = _summary(rng)
        before = _checks(s)
        for key, f in IMPROVE.items():
            after = _checks({**s, key: f(s[key])})
            assert set(before) == set(after)
            for name in before:
                assert after[name] >= before[name], (key, name, s)                      # True never becomes False


PASSING = dict(mean_R_net=0.30, t_net=4.0, sharpe_1x=2.0, max_dd_1x=0.05, trades=3000, quarters_pos="8/8", pct_pos_months=0.8,
               mean_R_net_ex_top5_tickers=0.1, dsr=0.99, mean_R_net_2x_slip=0.1, breakeven_ticks=3.0, profit_factor=1.5)


def test_a_missing_or_nan_metric_fails_its_check_and_never_crashes():
    base = _checks(PASSING)
    failing = sorted(k for k, v in base.items() if not v)
    assert all(k.startswith("3.") for k in failing) and len(failing) == 2                 # only the nulls (not in this summary) fail
    for key in IMPROVE:
        bad = {**PASSING, key: float("nan") if key != "quarters_pos" else ""}
        got = _checks(bad)                                                                 # must not raise
        flipped = [n for n in base if base[n] and not got[n]]
        assert flipped, f"{key} = NaN/empty did not fail any check (fail-closed violated)"
    dropped = {k: v for k, v in PASSING.items() if k != "t_net"}                          # the column is simply absent
    assert not _checks(dropped)["1. mean net R ≥ 0.08 with t ≥ 2"]
