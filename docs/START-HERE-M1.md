# Start here: M1 (real data on disk) and M1b (what does it really cost?)

For Shirel, on your own computer. Written 30.12.2026; the commands are checked against the code by
`strategy_b/test_docs_commands.py`. Everything here uses **market data only**: no orders, no live account, no funding.

**Four rules for the whole checklist**
1. **Never paste your keys into a chat, a commit, an issue or a screenshot.** If you do, regenerate them at Alpaca.
2. **Never download or open 2024 or later** (the holdout). Every script refuses it; do not look for a way around.
3. **Do not run DEV-A yet** (step 9). The preregistration must be signed first.
4. Commit and share only **text results** (the outputs named in step 10). Never `data/`, `.env`, or key files.

## 1. Alpaca account (about 15 minutes)
1. Sign up at alpaca.markets and choose the **paper trading** account. No funding, no live account.
2. Generate a **paper API key and secret**. The secret is shown once: put both in a password manager.
3. The same keys read market data. Whether the free plan serves what we need (SIP history back to 2016, delisted names, quotes) is exactly what the probe (step 5) tells us.

## 2. The code (about 15 minutes)
```
git clone https://github.com/shirelbuisness/Stock_momentum.git
cd Stock_momentum
git checkout night/2026-12-30
python -m venv .venv
source .venv/bin/activate          # Windows PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

## 3. Keys, safely (5 minutes)
Pick ONE of these. The scripts read only `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY`.

**A. A local `.env` file** in the repo root (the scripts load it on the command line; it is in `.gitignore`):
```
APCA_API_KEY_ID=your-key-id
APCA_API_SECRET_KEY=your-secret
```
Check that git ignores it before anything else: run `git check-ignore -v .env`. It must print a line naming `.gitignore`. If it prints nothing, STOP and fix `.gitignore` first.
(`.env` is read by the scripts you run yourself, not by the test suite on purpose.)

**B. Shell variables** for this terminal session only:
```
export APCA_API_KEY_ID=your-key-id          # PowerShell: $env:APCA_API_KEY_ID="your-key-id"
export APCA_API_SECRET_KEY=your-secret      # PowerShell: $env:APCA_API_SECRET_KEY="your-secret"
```

## 4. Tests (about 15 minutes, no network)
```
cd strategy_b
python -m pytest -q
```
Expect all tests to pass (about 250; the exact number is in CLAUDE.md). Anything red: stop and send the last 30 lines.

## 5. The probe (5 minutes) — decides GO / NO-GO
```
python fetch_b_data.py probe
```
Read it with the trader. It checks SIP 1-minute bars for 2016, multi-symbol paging, three delisted names (TWTR, SIVB, BBBY), a 500-symbol request and a split.
- **GO** -> step 6.
- **"ONLY WITH asof" on the delisted names** -> the pipeline will lose delisted stocks (survivorship). Stop and decide: label every result "survivor-biased", or find another source.
- **The 500-symbol request fails** -> tell me; the batch size changes (the download takes about 2.5x longer).
- **Anything else red** -> send me the output (it contains no keys).

## 6. Download (about 3 hours, unattended; each stage resumes if interrupted)
```
python fetch_b_data.py assets
python fetch_b_data.py daily --start 2015-11-01 --end 2023-12-31
python fetch_b_data.py opening --start 2015-11-01 --end 2023-12-31
python fetch_b_data.py fullday --start 2016-01-01 --end 2023-12-31
python fetch_b_data.py validate
```
- Needs about 5 to 10 GB of disk. If a stage stops (network, rate limit), run the same command again: it continues where it stopped.
- **Never pass an `--end` after 2023-12-31.**
- `validate` must print **DATA GATE PASSED**. If not, send me `data/validation.csv`.

## 7. Look at the data warnings (15 minutes)
- `data/identity_warnings.csv`: possible ticker reuse (two companies under one symbol). Do not delete anything; bring it to the meeting.
- `data/validation.csv`: warnings about holidays and half days.

## 8. Sign the preregistration (you + the trader; do this BEFORE step 9)
Use `docs/signing-sheet-B.md`. Read the prereg's *Definitions* section and `docs/gate-power-2026-12-16.md` first.
Also agree, **before running step 9**, the pass marks of the cost measurement. They are proposals in `strategy_b/m1b_report.py` and `strategy_b/m1b_overlap.py` (see their docstrings); write down the ones you accept.

## 9. M1b: what does it really cost? (about 1.5 hours, market data only, before reading any returns)
```
python m1b_sample.py --data data
python fetch_b_data.py ticks --trades data/m1b_sample.csv
python fetch_b_data.py trigger_quotes --trades data/m1b_sample.csv
python m1b_report.py --sample data/m1b_sample.csv
python m1b_overlap.py --data data --days 60
```
- `m1b_sample.py` runs the base rules internally with all output hidden and keeps **no P&L**; it adds nothing to the trial log. Do not open any temporary trades file.
- `m1b_report.py` writes `data/m1b_report.md`: measured spread and entry cost against the 3 bp model, in dollars, bp and R. **A failed check means the cost assumption must not be signed as it stands.**
  Known limit: the first print through the trigger is not filtered by trade condition (odd lots etc.), so read the result as a good estimate, not a measurement of a real broker fill.
- `m1b_overlap.py` writes `data/m1b_overlap.md`: do the free IEX picks match the SIP picks at 09:35? About 8,000 calls (roughly 40 minutes at 190 a minute).

## 10. What to send me (text only)
`data/README_data.md`, the probe output, the first lines of `data/validation.csv`, `data/identity_warnings.csv`, `data/m1b_report.md`, `data/m1b_report.json`, `data/m1b_overlap.md`, `data/m1b_overlap.json`.
I review them with the `review-real-result` skill: preconditions first, then costs, then (only after signing) DEV-A.

## 11. Then DEV-A (only after step 8)
```
python run_dev_a.py
```
Add the flags you chose on the signing sheet (`--exit-cost-at-exit-px`, `--dsr-var-exclude-replication`). It writes a draft `docs/results-DEV-A.md`; read it with me, in the order the skill lays out.

## If something goes wrong
| Symptom | Do |
|---|---|
| `set APCA_API_KEY_ID and APCA_API_SECRET_KEY` | the keys are not visible: re-check step 3 (for `.env`, run from the repo folder and check the file is named exactly `.env`) |
| HTTP 401 / 403 | wrong key, or a live key used on paper (or the reverse): regenerate the paper key |
| HTTP 429 | the client waits and retries by itself; if it keeps failing, wait 10 minutes and rerun the same command |
| a stage stops half way | rerun the same command; finished pieces are skipped |
| disk full | free 10 GB and rerun; do not delete `data/minutes` files by hand |
| a script says `HOLDOUT GUARD` | working as designed: you asked for 2024 or later. Do not look for a way around it |
