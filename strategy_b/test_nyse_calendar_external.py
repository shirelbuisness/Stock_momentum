"""nyse_calendar.py vs two independent, maintained calendar libraries (exchange_calendars XNYS and
pandas_market_calendars NYSE). Verified 28.11.2026: 2,264 sessions and 17 early closes (all 13:00) in 2015-2023,
identical in all three. Skips when a library is not installed (they are test-only dependencies)."""
import pandas as pd
import pytest

import nyse_calendar as C

START, END = "2015-01-01", "2023-12-31"


def _ours():
    return set(C.trading_days(START, END)), C.early_close_map(START, END)


def test_matches_exchange_calendars_xnys():
    xc = pytest.importorskip("exchange_calendars")
    cal = xc.get_calendar("XNYS", start=START, end=END)
    days = {d.strftime("%Y-%m-%d") for d in cal.sessions}
    early = {d.strftime("%Y-%m-%d"): cal.session_close(d).tz_convert("America/New_York").strftime("%H:%M")
             for d in cal.early_closes if START <= d.strftime("%Y-%m-%d") <= END}
    ours_days, ours_early = _ours()
    assert days == ours_days and len(days) == 2264
    assert early == ours_early and len(early) == 17


def test_matches_pandas_market_calendars_nyse():
    pmc = pytest.importorskip("pandas_market_calendars")
    sch = pmc.get_calendar("NYSE").schedule(START, END)
    days = {d.strftime("%Y-%m-%d") for d in sch.index}
    ny = lambda s: s.dt.tz_convert("America/New_York").dt.strftime("%H:%M")
    close = ny(sch["market_close"])
    early = {d.strftime("%Y-%m-%d"): c for d, c in close.items() if c != "16:00"}
    ours_days, ours_early = _ours()
    assert days == ours_days and early == ours_early
    assert set(ny(sch["market_open"])) == {"09:30"}                   # no late opens in the DEV range
