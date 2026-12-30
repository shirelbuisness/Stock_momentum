# Stock Momentum's: intraday US-stock trading system (paper first)

Two partners: Shirel (developer, CS + biology student; prefers Hebrew in chat, code and docs in English) and a trader partner.
Goal: a machine that, after ALL costs, makes more money than it loses. Fail fast on real data; paper trade; only then real money.

## Where things stand (27.11.2026)
- **Strategy B (ORB on Stocks in Play) is the current focus.** It has the strongest published evidence (Zarattini, Barbon & Aziz 2024).
- Code: `strategy_b/` (standalone; not yet on the shared engine). **277 tests pass** (the Parquet one needs pyarrow, the two external-calendar ones need exchange_calendars / pandas_market_calendars; CI runs them all on every push: `.github/workflows/tests.yml`).
- **NOTHING has run on real market data yet.** Every result so far is synthetic. The next step is the real Alpaca probe.
- Strategy A (6 red candles → reversal) and C (SPY momentum) exist in the claude.ai Project "Stock Momentum's", not here.
  Another cloud session built `scripts/run_all.py` + `src/` for A in a repo that is NOT on GitHub. If it is needed, ask Shirel.

## Next step (do this first)
1. `pip install -r requirements.txt && cd strategy_b && python -m pytest -q` → expect `277 passed` (~15 min; skips without the optional test libraries).
2. Shirel sets `APCA_API_KEY_ID` / `APCA_API_SECRET_KEY` (free Alpaca account) in her shell or a gitignored `.env` (the scripts load `.env` on the command line; tests never do). Step-by-step checklist: `docs/START-HERE-M1.md`.
3. Download + `validate` only (`fetch_b_data.py probe`, then the runbook stages), then **sign the prereg before the first DEV run** (its own rule; the decision list is `docs/roadmap-B.md` M2 and `docs/signing-sheet-B.md`), then the blinded **M1b cost measurement** (`m1b_*.py`, before any returns are read).
4. `python run_dev_a.py` (one command: probe → download → validate → DEV-A → ticks → rerun → shortlist → draft `docs/results-DEV-A.md`; stops at NO-GO). Step by step instead: `docs/strategy-B-data-runbook.md`.
5. Read the draft with her: probe (GO / NO-GO, delisted-names line, 500-symbol line), data gate (+ `identity_warnings.csv`), the B0-replication sanity gate, then the numbers.

## Files
| Path | What |
|---|---|
| `strategy_b/fetch_b_data.py` | Alpaca downloader (probe, assets, daily, opening, fullday, validate, ticks). Resumable, atomic writes |
| `strategy_b/b_mvb.py` | Backtester: 15 versions in one day-major pass, all costs, nulls, paired tests + Holm, holdout guard |
| `strategy_b/viz_b.py` | Independent re-implementation of the base rules (verifier) + trade screenshots + replay video |
| `strategy_b/fake_alpaca.py`, `synth.py` | Offline fake Alpaca + seeded synthetic market (tests only) |
| `strategy_b/variants_b.json` | The 14 frozen versions + base |
| `strategy_b/gate_stats.py` | DSR, random-skip null, Hansen SPA, PBO (CSCV), expected cone (iid + day-block) |
| `strategy_b/gate_b.py` | Mechanical DEV-A shortlist / DEV-B confirmation / holdout pass gate per the prereg |
| `strategy_b/run_dev_a.py` | The whole runbook as one command + a draft `docs/results-DEV-A.md` |
| `strategy_b/run_dev_b.py` | DEV-B after signing: mechanical DEV-A shortlist → DEV-B (base + shortlist) → ticks → rerun → `gate_b.py confirm` → draft `docs/results-DEV-B.md` |
| `docs/paper-order-path-B-design.md` | Paper order path design (DRAFT, to sign before any order code) + decisions D1–D6 |
| `strategy_b/beta_b.py` | Market exposure of the long-only base vs SPY (plan v3 §5) |
| `strategy_b/paper_gate_b.py` | Paper → live gate (slippage vs model, top-N overlap, expectancy CI), offline |
| `strategy_b/nyse_calendar.py` | NYSE holidays + 13:00 closes 2015–2023 (default calendar of b_mvb.py) |
| `strategy_b/dry_run_b.py` | Offline 09:35 selection → order intents file (no broker code) |
| `strategy_b/paper_vs_cone.py` | Paper (shadow-fill) trades vs the expected cone |
| `strategy_b/shadow_day_b.py` | Paper SHADOW logger, no orders: a finished session's selection + the backtest's fill model → `paper_trades.csv` / `live_selection.csv` / `model_refs.csv` |
| `strategy_b/spread_b.py` | Half-spread calibration from SIP quotes (`fetch_b_data.py quotes`), diagnostic only |
| `strategy_b/to_parquet.py` | Optional Parquet copy of the data (identical results) |
| `strategy_b/reference/b_mvb_ref.py` | Frozen pre-speed-work engine; never edit (equivalence test) |
| `strategy_b/m1b_sample.py`, `m1b_report.py`, `m1b_overlap.py` | M1b: blinded entry sample (no P&L), measured entry cost vs the model (via `fetch_b_data.py trigger_quotes`), IEX-vs-SIP top-N overlap; proposed pass marks on the signing sheet |
| `docs/START-HERE-M1.md` | Checklist for the first real run on Shirel's machine (account, keys, probe, download, M1b), commands checked by `test_docs_commands.py` |
| `strategy_b/power_b.py` | Simulated power of the holdout gate at a given true edge (whole-day resampling); rerun on real DEV-A trades |
| `docs/gate-power-2026-12-16.md` | Result of the power simulation on the synthetic trade shape: the gate is strict, t ≥ 2 binds; R-drawdown limit withdrawn |
| `docs/signing-sheet-B.md` | One page for the prereg meeting: every open choice, options, the code switch for each (blank "chosen" column) |
| `docs/roadmap-B.md` | Milestones M0–M8 with gates, kill points, checklists and the decision list |
| `docs/strategy-B-final-plan-v3.md` | Authoritative plan: versions, testing protocol, regime/portfolio |
| `docs/preregistration-B-draft.md` | Locked rules + pass gate (NOT signed yet; open choices marked [ ]) |
| `docs/strategy-B-data-runbook.md` | Exact commands, time and disk estimates |
| `docs/build-log-strategy-B-mvb.md` | Boss reviews: bugs found and fixed, open issues (R9 same-bar finding) |
| `.claude/skills/` | Project rules. Load them: conventions (all work), rigor (any backtest/result), order-risk (any order code), **review-real-result (any first real-data report: preconditions, reading order, red flags, what a reviewer may not change)** |

## Non-negotiable rules
- **Always include costs** in every number (commission + half spread + slippage). Report gross only when labelled.
- **Holdout 2024–2025 is opened ONCE**, for base + at most 2 promoted versions. Both scripts refuse 2024+ without `--open-holdout`. Never bypass this, and never download 2024+ data early.
- **"Zero losing trades" is not a goal.** It is overfitting. Targets: positive after costs, ≥ 60% positive months, max DD < 25% of equity on the 1× curve (gate; R-drawdown is only a diagnostic), positive at 2× slippage.
- **Every backtest run is a trial**, logged automatically in `experiments/trials.csv` (it feeds the Deflated Sharpe). Don't delete rows.
- **One knob per version.** New ideas go to the backlog, not into the running cycle.
- **No decision between base and the stop variants on pessimistic numbers alone** (finding R9): resolve the ambiguous minutes with `fetch_b_data.py ticks` and rerun with `--ticks`.
- **Paper only.** Never write code that can place live orders.
- **Before building anything with a UI** (dashboard, app), show Shirel design options and let her choose.
- **Check your work like "the boss":** run the tests, recompute one number by hand, say plainly what was NOT verified.
- Secrets: env or `.env` only (gitignored). Never print keys.

## Known open issues
- Alpaca's asset list is today's view, so long-delisted names may be missing (survivorship). The probe measures it.
- Ticker reuse can mix companies: `validate` now lists likely cases (`data/identity_warnings.csv`) for a spot check, it does not remove them. The ETF filter is a name heuristic.
- Built on the night of 27.11 (synthetic-tested only): DSR, random-skip null, Hansen SPA, PBO, day-block cone, `gate_b.py`, NYSE calendar, short shadow, dry run, Parquet. Session 2 the same night: market beta, B0-replication sanity gate, holdout pass-gate checker, `run_dev_a.py`, identity warnings, paper → live gate. Session 3: paper shadow logger (IEX-aware ranking), SIP-quote spread calibration, paper-gate rehearsal. Session 4 (28.11): paper order path design doc, `run_dev_b.py`, fix: `fetch_b_data.py daily` now keeps earlier years and splits across calls. See `docs/night-log-2026-11-27.md`.
- The cloud environment blocks `data.alpaca.markets` and has no keys: the real run must happen on Shirel's machine, or after the host + key are added to the environment.
- Follow-up 28.11 (`docs/followup-2026-11-28.md`): calendar = exchange_calendars + pandas_market_calendars exactly; DEV-A-size run 14.8 min / 5 GB RAM on 1 core (synthetic, `bench_b.py`); SPA size at n = 1,259 ≈ 5.8% at 5%, 12.5% at 10% (engine-shaped H0); beta needs real data.
- **Finding R10 (30.12):** the engine's "1 tick through the trigger" comparison missed 6% of exact one-cent crossings (float rounding); fixed with a tolerance in the engine, the independent checker and the frozen reference (3.96% of synthetic trades shift; real-data effect unknown). See `docs/build-log-strategy-B-mvb.md` Round 8 and `docs/session-2026-12-30.md`.
- The prereg must still pick: the Sharpe sizing, the breakeven-slippage threshold (1 or 2 ticks), the net-R bar (+0.05R or +0.08R), and the cost-filter multiple (3× or 5×).


## Action log
After each git push, deploy, deletion or external request, append one plain-words line to ACTIONS.md (date, action, target, result).
