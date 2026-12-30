# Strategy B: signing sheet (for the prereg meeting, Shirel + trader)

Purpose: every choice that changes a number or a gate, on one page, with what each option does and how it is switched
on in the code. **Nothing here is decided.** The "Suggested" column is Claude's recommendation; the "Chosen" column
is blank on purpose. The prereg (`docs/preregistration-B-draft.md`) must be edited and signed with your choices
**before the first real DEV-A run**; after that, any change = v2 with a date and a reason.

**Read first (added 16.12.2026):** the prereg draft's new *Definitions* section (what R, net R, Sharpe, drawdown, months and quarters mean in the code) and `docs/gate-power-2026-12-16.md` (how strict the holdout gate is, by simulation).

How to use: tick one box per row, write the date, sign at the bottom, then copy the choices into the prereg's `[ ]`
brackets (the open ones) and the new lines (the added ones).

## Part 1. Already open in the prereg (the brackets)
| # | Choice | Options | Suggested | Chosen | What it changes |
|---|---|---|---|---|---|
| 1 | Net-R bar (pass gate 1, holdout) | ☐ +0.05R  ☐ +0.08R | +0.08R: the half spread (3 bp) is still an assumption until SIP quotes calibrate it, so ask for a margin. (Simulation, row 12: with fat-tailed trades t ≥ 2 already forces the mean above ~0.09R, so this choice may not bind in practice.) | | `gate_b.py holdout --net-r-bar` (required, no default) |
| 2 | Breakeven-slippage bar (pass gate 7) | ☐ 1 tick  ☐ 2 ticks per side | 2 ticks: the plan's reading rule is "B as specified does not get deployed below 2" | | `gate_b.py holdout --breakeven-ticks-bar` (required, no default) |
| 3 | F1 cost-filter multiple | ☐ 3×  ☐ 5× | team call. **Note:** the frozen `variants_b.json` has 5×. Picking 3× means editing that file, which needs your explicit approval and a new freeze date. Look at how many trades F1 keeps on DEV-A before reading its result (on the synthetic bench, 5× kept none) | | `min_stop_cost_mult` in `variants_b.json` |
| 4 | Sizing of the portfolio items (Sharpe, drawdown, months, quarters) | ☐ 1× equal notional (equity/20 per name, as implemented)  ☐ equal $ risk per trade with a per-name notional cap | 1× equal notional, and **report the share of trades where an equal-$-risk size would hit the cap**. External review prefers equal $ risk + cap (equal notional lets the most volatile names dominate risk). Checked on the benchmark trades: at 0.25% risk per trade and a 5% (or even 10%) per-name cap, the cap binds on **100%** of trades for the base, L1 and L2 (the uncapped size would be 82%, 33% and 16.5% of equity), so the two options give nearly the same series. Mean R per trade stays equal-$-risk as a normalising unit, not the dollars actually risked | | which daily series feeds Sharpe, drawdown, months, quarters. Equal-$-risk-with-cap is **not built**; if chosen it becomes a switch before DEV-A |

## Part 2. Not in the prereg yet, but they change numbers (decide before DEV-A is read)
| # | Choice | Options | Suggested | Chosen | Switch in the code (default = today's behaviour) |
|---|---|---|---|---|---|
| 5 | Exit-leg cost price | ☐ cost computed at the trigger price (as now)  ☐ at the exit's own price ("bp per side") | team call. At the exit price is the stricter reading of "bp per side"; effect on synthetic data ≈ −0.002R/trade on average, −0.026R at worst, and it is larger on big winners. Must be fixed before DEV-A: after that it is a new trial | | `--exit-cost-at-exit-px` (also on `run_dev_a.py` / `run_dev_b.py`); the independent verifier supports it |
| 6 | DSR trial accounting | ☐ every run counts in N and in the variance (as now)  ☐ the replication run counts in N but its Sharpe is left out of the variance | second option: the commission-only replication has a Sharpe ≥ 2 by design, which would inflate the variance and lower every DSR for a reason unrelated to selection. N is unchanged either way | | `--dsr-var-exclude-replication` |
| 7 | SPA rule | ☐ add "SPA p > 0.10 → no version is shortlisted"  ☐ leave it out  ☐ tighten to 0.08 | add at 0.10 and write the measured false-shortlist rate (~12.5% at DEV-A length) next to it; DEV-B is the real guard | | already in `gate_b.py shortlist` at 0.10 |
| 8 | Ticker-reuse warnings | ☐ warn only  ☐ exclude flagged ticker-days (a data rule) | decide **after** looking at `data/identity_warnings.csv` from the first download, and **before** DEV-A numbers are read | | not implemented as an exclusion yet |
| 9 | "≥ 6 of 8 quarters" | ☐ ≥ 6 positive calendar quarters  ☐ exactly 8-quarter windows | ≥ 6 positive calendar quarters (as implemented) | | `gate_b.py holdout` |
| 10 | Survivorship label | ☐ accept "survivor-biased" on every result  ☐ add a source for inactive tickers | depends on the probe's delisted-names line | | wording of every report |
| 11 | Months and quarters items (6b, 6c) on the holdout | ☐ keep as vetoes (as now)  ☐ report as description only; judge them on DEV-A and DEV-B pooled | keep as written. External review argued they are noisy (a true Sharpe-1.0 strategy passes ≥ 60% months over 24 months only ~54% of the time if returns are normal). Our simulation on the benchmark trade shape says they are **not the driver**: dropping both lifts the joint pass rate at +0.08R only from 33% to 37%. Revisit with real DEV-A trades | | `gate_b.py holdout` (items 6b, 6c) |
| 12 | Gate strictness (simulated, `docs/gate-power-2026-12-16.md`) | ☐ accept: keep the holdout gate as written  ☐ discuss before signing | accept knowingly. On the benchmark trade shape a true edge exactly at +0.08R passes the simulated items only ~1/3 of the time; ~+0.14R is needed for 80%. The binding item is **t ≥ 2** (fat-tailed single trades), and the +0.05R vs +0.08R bar (row 1) made **no difference** there. Re-run `power_b.py` on real DEV-A trades before relying on any of this | | nothing changes in code |
| 13 | The plan's "max DD ≤ ~15R" target | ☐ withdrawn: gate 5 (< 25% on the 1× curve) replaces it; R-drawdown stays a diagnostic  ☐ keep (then define it) | withdrawn. Median R-drawdown over a 2-year holdout is ~148R at +0.08R, ~104R at +0.15R, ~47R at +0.30R on the benchmark trade shape, so a 15R limit could never be met; the 1× drawdown for the same runs is 0.7–2%, so the 25% gate is only a catastrophe guard | | wording already changed in the prereg Definitions, plan v3 §1 and CLAUDE.md |
| 14 | M1b cost-measurement pass marks (`m1b_report.py`) | ☐ accept the proposed marks  ☐ change them (write the values) | accept: (1) median measured half spread ≤ 1.5× the model's (3 bp or half a tick); (2) median excess entry cost ≤ 0.05R; (3) median round-trip cost ≤ 0.20R (what a 5× cost filter caps); (4) 90th percentile round trip ≤ 0.33R (what 3× caps). Agree BEFORE running: the values used are recorded in the report's JSON. A FAIL means do not sign the 3 bp / 1-tick cost assumption as it stands | | arguments of `m1b_report.py` |
| 15 | M1b IEX-vs-SIP overlap pass marks (`m1b_overlap.py`) | ☐ accept: mean and median overlap ≥ 0.80 over 60 sampled DEV days  ☐ change | accept (16 of 20 names on a typical day; the paper → live gate uses 80% too). A FAIL means a paid real-time SIP plan or a different 09:35 ranking before paper trading; it says nothing about the edge | | arguments of `m1b_overlap.py` |

## Part 3. Can wait (no effect on DEV-A numbers)
- **Scratch threshold** |R| ≤ 0.05: a report label only. Keep.
- **Cone method for paper monitoring:** day-block (as implemented). Needed at paper time.
- **DEV-B versions:** base + shortlist only (default) or all 15 (so PBO is meaningful). Needed at DEV-B.
- **"Measured half spread":** which statistic (median of all legs / entry-leg median / by price bucket / each trade's own). Needed before any re-costed run; that run is a new trial.
- **Live ranking feed (IEX vs paid SIP) and paper order path D1–D6:** after DEV/holdout, see `docs/paper-order-path-B-design.md`.

## Part 4. Invariants (not up for a vote; included so everyone signs the same thing)
- Every number includes commission + half spread + slippage. The holdout 2024–2025 is opened once, base + at most 2 versions.
- Every backtest run is a trial. No decision between base and the stop versions on pessimistic numbers alone (finding R9).
- Paper only until a separate live decision. Nothing in this repo can place a live order.

Signed: ____________ (developer)   ____________ (trader)      Date: ____________

*(After signing: edit the prereg with the chosen values, commit it, and only then run `python run_dev_a.py` with the
matching flags from Part 2. If a flag was chosen, use the same flag on `run_dev_b.py` and the holdout run.)*
