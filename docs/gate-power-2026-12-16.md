# How strict is the holdout gate? Simulated power (16.12.2026)

Tool: `strategy_b/power_b.py` (8 tests). It answers: *if the strategy had a given TRUE mean net R per trade, how often
would the holdout pass gate say ALIVE?* Method: take the trade shape of a finished run, shift every trade so the mean
equals the true edge, resample whole days (so same-day clustering stays), score each resample with the report's own
`summarize()` and `gate_b.py`'s constants. Details and limits are in the tool's docstring.

## Result on the synthetic benchmark trade shape
Trade shape used: `bench_b.py` market (1,259 DEV-A-size days), base version: 9.4 trades per day, SD 3.3R per trade,
win rate 3.4%. **These are synthetic trades (a random-walk market with costs), not real ones.** 500 resamples of 502
holdout days per row. Items 3 (nulls), 4 (DSR), 5a (2× slippage), 7 (breakeven slippage) and Holm cannot be simulated
from one run, so the last two columns are **upper bounds** of the real gate's pass rate.

| true mean net R | t ≥ 2 and mean ≥ bar | Sharpe 1× ≥ 1 | quarters ≥ 6/8 | months ≥ 60% | ex top-5 tickers > 0 | **all simulated items** | **without months & quarters** |
|---|---|---|---|---|---|---|---|
| +0.00 | 1% | 20% | 22% | 18% | 9% | **1%** | **1%** |
| +0.05 | 16% | 57% | 58% | 44% | 40% | **14%** | **16%** |
| +0.08 | 37% | 79% | 73% | 64% | 66% | **33%** | **37%** |
| +0.10 | 57% | 88% | 83% | 76% | 79% | **52%** | **57%** |
| +0.15 | 88% | 99% | 94% | 92% | 97% | **83%** | **88%** |
| +0.20 | 99% | 100% | 99% | 99% | 100% | **98%** | **99%** |
| +0.25 | 100% | 100% | 100% | 100% | 100% | **100%** | **100%** |

(Max DD 1× < 25% and ≥ 1,000 trades passed in 100% of resamples at every edge level.)

## What it says (on this shape)
1. **A real edge exactly at the bar usually reads FAIL.** At +0.08R true edge the simulated items pass about a third of
   the time; about +0.14R is needed for an 80% chance. That is a strict gate: good for protecting money, but it should
   be accepted knowingly, not discovered after the holdout is spent.
2. **The binding item is t ≥ 2**, not the months or quarters items. Single trades are fat-tailed (SD 3.3R against a mean
   of ~0.1R), so 2 years of ~4,700 trades give a standard error near 0.05R. Dropping the months and quarters items lifts
   the joint pass rate only from 33% to 37% at +0.08R. (The external review's normal-returns table suggested the months
   item alone was a problem; with this trade shape it is not the driver.)
3. **The net-R bar choice (+0.05R vs +0.08R) made no difference** here: the tables for both bars are identical, because
   t ≥ 2 already forces the sample mean above ~0.09R. It would matter only if the real standard error is much smaller
   (less fat-tailed trades or more of them). Rerun on real DEV-A trades before treating the bar as a real choice.
4. **Drawdown in R is not a usable limit.** Median R-drawdown over a 2-year holdout: ~148R at +0.08R, ~104R at +0.15R,
   ~47R at +0.30R. The plan's "≤ ~15R" target is therefore withdrawn (prereg Definitions section). On the equal-notional
   1× curve the same drawdowns are 0.7–2% of equity, so the 25% gate is only a catastrophe guard.

## Correction to the chat summary of 15.12
My first ad-hoc run proxied Sharpe, months and quarters with sums of R and reported 26% at +0.08R and 79% at +0.15R. The
tool uses the gate's own 1× metrics: 33% and 83%. The conclusion (strict gate, t ≥ 2 binding) stands; the months and
quarters items matter less than I said.

## What this does NOT tell us
- The true trade shape. Real ORB trades may have a different win rate and SD (the plan cites ORB win rates of about
  17–25% at a 10%-ATR stop, not 3.4%). Rerun `python power_b.py --run runs/<DEV-A run> --bar 0.08` on the real DEV-A trades.
- The joint power including nulls, DSR and the 2× slippage item (all lower or equal).
- Whether the edge exists: this is power, not evidence.
