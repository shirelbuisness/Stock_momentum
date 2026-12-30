---
name: review-real-result
description: Procedure for reviewing the FIRST real-data outputs of Strategy B (data gate, M1b cost measurement, DEV-A, DEV-B, holdout): reading order, what to verify by hand, red flags, kill points, what a reviewer may and may not change. Use whenever a runs/<...>/report.md, docs/results-DEV-*.md, quotes/overlap measurements or a gate_*.md file from real data is shown, or the user asks "what do the results say".
---

# Review a real result (Strategy B)

Why this exists: the first real numbers are where a project fools itself. The rules below fix the order of reading,
what must be checked before believing a number, and what nobody may do afterwards. Load it together with
`backtest-and-experiment-rigor` (statistics, nulls, causal checklist) and `trading-system-conventions`.
Before this skill, nothing in this repo has run on real data. Do not assume a result is real: check section 1.

## 1. Preconditions: stop and say so if any fails
| Check | How | If it fails |
|---|---|---|
| Is it real data? | `data/README_data.md` and the run's `config.json` (`daily`, `minutes` paths); the report's data fingerprint is not a synthetic seed | Label everything "synthetic"; none of the rules below about decisions apply |
| Prereg signed BEFORE the first DEV run | `docs/preregistration-B-draft.md` signature line filled + git log date earlier than `runs/<stamp>` | Say plainly: "DEV-A was run before signing. Results are diagnostic only; the cycle needs a v2 prereg." Do not hide it |
| Period | `config.json` start/end | `end` >= 2024-01-01 and this is not the single announced holdout run: refuse. Never request, download or open 2024+ data |
| Code and data identity | `git rev-parse HEAD` = the run's code sha if recorded; the data fingerprint matches the one in `trials.csv` | Say which part is unverified |
| Trial log complete | one row per run in `experiments/trials.csv`; N used by the DSR = rows + this run | Never delete rows. A missing run is a bug to report |
| Tests green on this checkout | `cd strategy_b && python -m pytest -q` | Fix red tests first |

## 2. Reading order (do not skip ahead to the P&L)
1. **Data diagnostics:** days skipped as data gaps, minute files on holidays, `validation.csv` warnings, `identity_warnings.csv`
   (ticker reuse), the delisted-names line of the probe (survivorship label), SIP vs IEX caveats.
2. **Cost reality (M1b), if it exists:** measured half spread vs the model's 3 bp; entry cost in R; share of trades with cost
   above 0.20R / 0.33R round trip. Costs come before returns because they decide whether returns can exist.
3. **B0-replication sanity gate:** commission-only Sharpe >= 2.0 over DEV. Failing it means suspect DATA or CODE, not the strategy: stop.
4. **Base row:** trades, win rate, mean net R and its day-clustered t, **gross vs net (cost R per trade)**, same-bar stop %,
   share resolved by ticks. Under finding R9, base vs the stop versions is decided ONLY on the tick-resolved run (`--ticks`).
5. **Nulls:** random-entry and random-names (the null pool warning: full-day bars exist only for top-RVOL + the random sample).
6. **Versions:** paired day-level t, Holm, then the gate statistics (SPA, PBO, DSR with the trial count, random-skip for filters).
7. **Exposure:** beta vs SPY and the F8 red-signal split.
8. **Shortlist / confirmation / holdout:** only what `gate_b.py` prints. Never a hand-edited list.
9. **Power:** `python power_b.py --run <run> --bar <chosen>` on the REAL trade shape; say what a true edge at the bar would have passed.

## 3. Verify before believing (the boss check)
- Independent verifier on the real trades: `viz_b.verify_all(trades, minutes_dir, "<version>", **rule)` for base, L1, L2, L4. Expect 100% match.
  A mismatch is a bug in one of the two implementations until proven otherwise; report it before any interpretation.
- Recompute ONE trade by hand from the raw minute file (entry, stop, exit, cost per side, net R) and one summary number
  (e.g. the base's mean net R from `trades.csv` with plain loops).
- Check that gross > net on every trade (costs only hurt), that exit times respect the calendar (half days exit at 12:58),
  and that no trade date is >= 2024-01-01.
- Say what you did NOT check.

## 4. Red flags (treat as a bug until explained)
Profit factor > 2.5; zero losing months; net Sharpe > 3; win rate above ~50% at a 10%-ATR stop; any profit on a random-walk
control; edge gone at 2x slippage or with the measured spread; a result that flips sign between pessimistic and tick-resolved
same-bar handling; same-bar share > 25%; profit concentrated in a handful of days or tickers (top-5 tickers removed must stay > 0).

## 5. Kill points (written in advance; the roadmap has the full table)
- Replication sanity gate fails -> debug data/code. No strategy conclusion.
- Base gross edge vs the random-entry null <= 0 -> kill the idea (no tuning rescues a signal with no edge).
- Empty shortlist (or SPA p > 0.10) on DEV-A, or nothing confirmed on DEV-B -> B as pre-registered is dead.
- Holdout verdict FAIL or FRAGILE -> no paper trading for that version.

## 6. What a reviewer may NOT do after seeing results
- Edit `variants_b.json`, a gate threshold, the cost model or the preregistration. A change is a v2 with a date and a reason.
- Drop "bad" days, tickers or years to improve a number. A data rule after seeing returns is a new trial and a new prereg line.
- Add a knob to the running cycle. New ideas go to `docs/ideas-backlog-b.md` and count as trials when run.
- Re-run until it looks better. Every run is a trial in `experiments/trials.csv`.
- Treat the power numbers, the nulls or the SPA p as a verdict by themselves. The verdict is the mechanical gate output.

## 7. Output format (as in the rigor skill, section 10)
1. **Verdict:** KILL / REFINE / CANDIDATE / NOT EVALUABLE, with the blocking reasons.
2. Preconditions table (section 1): pass / fail / unknown.
3. Numbers in reading order, each with costs included, the trial count so far, and the day count next to every t.
4. Verifier match counts and the hand recomputation.
5. Red flags found.
6. **NOT verified**, and what would settle each item.
7. Decisions that belong to Shirel and the trader (never decided by the reviewer).
