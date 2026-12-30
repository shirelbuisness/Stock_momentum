# Strategy B roadmap: milestones, checklist, decisions (29.11.2026)

**Goal:** a machine that, after ALL costs, makes more money than it loses. Fail fast on real data → paper → only then
real money. **Where we are:** the whole research pipeline is built and tested (165 tests, CI green), but **not one
number from real market data exists yet.** Everything below M0 is still open.

Owners: **S** = Shirel, **T** = trader partner, **C** = Claude (cloud session: code, tests, reviews; no market data).
Where: 💻 = Shirel's own machine (the cloud environment blocks Alpaca and loses its disk), ☁️ = cloud session.

## Order of milestones (each one has a gate; failing a gate stops the line)
| # | Milestone | Gate to pass | Who / where | Rough effort |
|---|---|---|---|---|
| M0 | Pipeline built | 165 tests + CI green | C ☁️ | ✅ done |
| M1 | Real data on disk | Probe GO + DATA GATE PASSED | S 💻 | 1 evening (≈ 3 h unattended download) |
| M2 | Prereg signed | Every pre-DEV-A decision written in, signed by S + T | S + T | 1 meeting |
| M3 | DEV-A (2016–2020): explore | Replication sanity gate passes; first real numbers read | S 💻, C ☁️ reviews | 1 evening + review |
| M4 | DEV-B (2021–2023): confirm | ≥ 1 version (or base) passes `gate_b.py confirm` | S 💻, C ☁️ | 1 evening + review |
| M5 | Holdout (2024–2025): ONCE | Prereg pass gate items 1–7 → ALIVE | S + T together | 1 evening |
| M6 | Paper order path built | Design signed, 9 offline tests, 5 manual paper checks | C ☁️ code, S 💻 checks | 1–2 weeks |
| M7 | Paper trading | ≥ 3 months + paper → live gate passes | S + T daily/weekly | ≥ 63 sessions |
| M8 | Live decision | Separate team decision (IBKR), not automated | S + T | — |

**Kill points (fail fast, written in advance):**
- **M1:** delisted names missing → either accept "survivor-biased" as a label on every result, or add a source for inactive tickers. A data gate that keeps failing → fix the data before anything else.
- **M3:** B0-replication commission-only Sharpe < 2.0 → suspect data or code, **not** the strategy; stop and debug. If the base's gross edge vs the random-entry null is ≤ 0, kill the idea (rigor skill: no tuning saves a signal with no edge).
- **M4:** an empty shortlist, or nothing confirmed → B as pre-registered is dead. New ideas go to `ideas-backlog-b.md` and need a v2 prereg plus fresh data; never a second look at DEV-B.
- **M5:** FAIL → stop. FRAGILE (passes at base slippage but not at 2×) → not alive; no paper.
- **M7:** paper outside the expected cone (below p5) → check the implementation first; paper → live gate failing → no live money.

---

## M1: real data on disk (S 💻)
- [ ] Open a free Alpaca account (paper is enough for market data keys).
- [ ] On your own machine: `git clone`, `git checkout night/2026-11-27` (or `main` after merging PR #1), `pip install -r requirements.txt`.
- [ ] `cd strategy_b && python -m pytest -q` → **165 passed** before touching the API.
- [ ] Put `APCA_API_KEY_ID` / `APCA_API_SECRET_KEY` in your shell or a gitignored `.env`. Never commit or print them.
- [ ] `python fetch_b_data.py probe` → save the output. Read: GO / NO-GO, the delisted-names line (TWTR, SIVB, BBBY), the 500-symbol line.
- [ ] If GO: download (`assets → daily → opening → fullday`, ≈ 3 h, 5–10 GB), then `validate` → **DATA GATE PASSED**.
- [ ] Spot-check `data/identity_warnings.csv` (ticker reuse) and `data/validation.csv`.
- [ ] Commit only text outputs (probe output, validation summary) to a branch; never `data/`.
- **Do not run DEV-A yet.** The prereg says it must be signed before the first real DEV run (M2).

## M2: sign the prereg (S + T, ~1 meeting)
**Before the meeting read:** the prereg's new *Definitions* section and `docs/gate-power-2026-12-16.md` (the holdout gate is strict: a true edge at the bar passes only about a third of the time on the benchmark trade shape).

**Use `docs/signing-sheet-B.md`**: one page with every choice, options, a blank "chosen" column and the code switch for each (`--exit-cost-at-exit-px`, `--dsr-var-exclude-replication`; both default off = today's behaviour, tested).

Everything that changes a number or a gate must be written in **before** DEV-A is read. Recommended defaults are from `followup-2026-11-28.md` and the night log; they are proposals, not decisions.

**Must decide before DEV-A**
| Decision | Options | Recommendation |
|---|---|---|
| Net-R bar (pass gate 1) | +0.05R / +0.08R | team call (+0.08R is safer against a cost model that is still assumed) |
| Breakeven-slippage bar (pass gate 7) | 1 tick / 2 ticks per side (bp now reported too) | 2 ticks (the plan's "deploy only if ≥ 2" reading rule) |
| F1 cost-filter multiple | 3× / 5× | team call; on the synthetic bench, 5× filtered every trade. Check the F1 trade count on DEV-A before reading its result |
| Sharpe sizing (#6) | 1× equal notional / equal $ risk | 1× equal notional (as implemented); mean R per trade stays equal-risk |
| SPA rule (#4, #9) | add "SPA p > 0.10 → no shortlist" / leave it out / tighten to 0.08 | add it at 0.10 and write next to it the measured false-shortlist rate (~12.5%) |
| Trials in the DSR (#3, #8) | count short shadow + replication / ignore them | count both in N; leave the replication's commission-only Sharpe out of the cross-trial variance (needs a small code change before DEV-A) |
| Exit-leg cost price (#14) | cost at the trigger (as now) / at the exit price | team call; if "exit price", change `simulate_trade` AND the verifier independently before DEV-A (queue aj) |
| Ticker-reuse warnings (#10) | warn only / exclude flagged ticker-days | decide after looking at `identity_warnings.csv` from M1, before DEV-A is read |
| "6 of 8 quarters" wording (#11) | ≥ 6 positive quarters / exact 8-quarter count | ≥ 6 positive calendar quarters (as implemented) |
| Survivorship label (M1 probe) | accept "survivor-biased" / add inactive tickers | depends on the probe |

**Can wait (no effect on DEV numbers)**
- Scratch threshold (#2): keep 0.05R; reporting label only.
- Cone method (#5): day-block (as implemented); needed for M7.
- DEV-B versions (#15): base + shortlist (default, fewer trials) vs all 15 (PBO meaningful). Needed at M4.
- Which "measured half spread" statistic (#13): needed before any re-costed rerun; that rerun is a new trial.

- [ ] Fill every `[ ]` in `preregistration-B-draft.md`, add the SPA rule, date it, both sign. Any later change = v2 with date + reason.

## M1b: measure real costs BEFORE any P&L is read (S 💻 keys, C ☁️ reviews)
The external review's top recommendation: cost is the biggest risk (cost per trade ≈ 0.13–0.39R at a 10%-ATR stop; verified against our code). After M1 and **before DEV-A is read**; agree the pass marks first (the sheet's rows 14–15). Tools are built and rehearsed offline (`test_m1b.py`, `test_m1b_overlap.py`):
- [ ] `python m1b_sample.py --data data` → blinded sample of ~400 base entries across 2016–2020 (no P&L in the file; nothing logged as a trial).
- [ ] `python fetch_b_data.py ticks --trades data/m1b_sample.csv`, then `python fetch_b_data.py trigger_quotes --trades data/m1b_sample.csv`, then `python m1b_report.py --sample data/m1b_sample.csv` → measured spread and the ask at the first print through the trigger vs the model's 3 bp / 1-tick entry cost, in $, bp and R. A FAIL means the cost assumption must not be signed as it stands.
- [ ] `python m1b_overlap.py --data data --days 60` → IEX vs SIP top-N overlap on 60 DEV days (decides the live 09:35 feed; about 8,000 calls, 40 minutes).
- Commands and timings: `docs/START-HERE-M1.md`. Review with the `review-real-result` skill.

## M3: DEV-A 2016–2020 (S 💻 runs, C ☁️ reviews)
- [ ] `python run_dev_a.py` (probe → … → DEV-A → ticks → rerun → shortlist → draft `docs/results-DEV-A.md`). Expect ≈ 15 min per backtest pass at real size (synthetic bench: 14.8 min, 5 GB RAM), plus the tick download.
- [ ] Read in this order: data diagnostics → **B0-replication sanity gate** → base row (mean R net, same-bar share, R if OHLC path) → nulls → gate statistics → market exposure.
- [ ] Decide base vs stop versions **only on the tick-resolved run** (R9).
- [ ] `fetch_b_data.py quotes` + `spread_b.py` on the DEV-A run's own trades (diagnostic; a re-costed run is a new trial). The blinded measurement of the same question is M1b, done BEFORE this step.
- [ ] **F8 input:** the report's "Market exposure" section. F8 helps only if the base's mean net R on F8 red-signal days is negative after costs; otherwise half size beats skipping.
- [x] IEX vs SIP overlap is M1b (above); its result feeds the live ranking feed decision (#12 / D6).
- [ ] Measure the real runtime (queue z3).
- [ ] **Rerun the gate power on the real DEV-A trades:** `python power_b.py --run runs/<DEV-A run> --bar <chosen bar>`; if the real trade shape is much less fat-tailed, the picture changes (bar choice, t ≥ 2).
- [ ] C: boss review of the draft (verifier on real trades, one number by hand, NOT-verified list) → `docs/results-DEV-A.md` final.
- [ ] `gate_b.py shortlist` result recorded; **no hand edits to the shortlist.**

## M4: DEV-B 2021–2023 (after the signature)
- [ ] Decide #15 (which versions run).
- [ ] `python run_dev_b.py --dev-a <tick-resolved DEV-A run> --prereg-signed` → `gate_b.py confirm` → draft `docs/results-DEV-B.md`.
- [ ] Every confirmed version needs: paired t ≥ 2, same sign and ≥ ½ the DEV-A effect, DSR ≥ 0.95, positive at 2× slippage, random-skip p < 0.05 for filters.
- [ ] Optional stage 2 (≤ 2 knobs, only on survivors, +1 trial each), then DEV-B again.
- [ ] Pick base + at most 2 versions for the holdout, in writing, before downloading 2024+ data.

## M5: holdout 2024–2025, ONCE (S + T together)
- [ ] Only now: download 2024–2025 with `--open-holdout`.
- [ ] One run, same `code_sha`, base + ≤ 2 versions. `gate_b.py holdout --net-r-bar … --breakeven-ticks-bar …` (the signed values).
- [ ] Verdict ALIVE / FRAGILE / FAIL, written down with the date. Holm across the promoted versions.

## M6: paper order path (C ☁️ code, S 💻 manual checks); only for an ALIVE version
- [ ] Sign `docs/paper-order-path-B-design.md` decisions **D1–D6**: sizing (1× equal notional), B-specific position limits, exit 15:59:00 + safety flatten, halt/LULD rule, order throttle at 09:35, live ranking feed (from the M3 overlap measurement).
- [ ] Build `risk_b.approve()` + the paper-only order path (literal `paper=True`, refuses live URLs), the 9 offline tests against an extended fake Alpaca, order-risk skill checklist.
- [ ] Manual checks P1–P5 on the paper account (OTO with a stop entry, stop-leg replace after a fill, partial fills, rate limit, cancel-then-close).
- [ ] The shadow logger (`shadow_day_b.py`) runs next to every paper day.
- [ ] (Can start in parallel with M3–M5 as design + offline tests; **no orders before M5 says ALIVE**.)

## M7: paper trading (≥ 3 months)
- [ ] Daily: paper + shadow fills logged. Weekly: `paper_vs_cone.py` against the day-block cone; below p5 or above p95 → implementation check first.
- [ ] After ≥ 63 sessions: `paper_gate_b.py`: slippage ≤ 1.5× the model, live/backtest top-N overlap ≥ 80%, paper mean net R inside the backtest's 95% CI.
- [ ] Judge on **shadow** fills, never on Alpaca's paper fills.

## M8: live decision
- A separate team decision (broker, size, limits). Never automated by this code; nothing in this repo may place live orders.

---

## In parallel, any time (C ☁️, no market data needed)
- [ ] Merge PR #1 into `main` after S reviews it (and the follow-up branch into it).
- [x] The DSR-variance and exit-cost choices are now switches (default off), tested; the team only has to pick (signing sheet #5, #6).
- [ ] Keep `CLAUDE.md`, the runbook and the night/follow-up logs current; CI green on every push.
- [ ] Strategy A and C live in the claude.ai Project, not here. Portfolio work (plan v3 §5: B + C + A allocation) waits until B passes M5.

## Status snapshot (29.11.2026)
| Area | State |
|---|---|
| Downloader, backtester, verifier, gate tools, calendar, dry run, shadow logger, paper gate, one-command DEV-A/DEV-B | built, synthetic-tested |
| Tests / CI | 165 passed, CI green |
| NYSE calendar | matches exchange_calendars + pandas_market_calendars exactly |
| Runtime at DEV-A size (synthetic) | 14.8 min, 5 GB RAM, 1 core |
| SPA false-positive rate at n = 1,259 | ≈ 5.8% at 5%, 12.5% at 10% |
| Real data / keys | none; Alpaca blocked in the cloud environment |
| Prereg | draft rev 3, **not signed** |
| Paper order path | design draft only, no code (by design) |
