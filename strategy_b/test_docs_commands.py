"""Doc/code consistency: every `python <script>.py ...` command written in the operating docs must name a script that
exists in strategy_b/ and use only flags (and fetch_b_data.py stages) that script's own --help knows. This is a dry
run of the runbook's commands: it does not execute them, it checks them against the code, so a renamed flag or a
typo in a checklist is caught here and not at 2am with the data half downloaded."""
import glob
import os
import re
import subprocess
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DOCS = ["CLAUDE.md", "docs/strategy-B-data-runbook.md", "docs/roadmap-B.md", "docs/signing-sheet-B.md",
        "docs/strategy-B-final-plan-v3.md", "docs/gate-power-2026-12-16.md", "docs/START-HERE-M1.md"]
CMD = re.compile(r"python3?\s+([A-Za-z0-9_./-]+\.py)([^`\n]*)")
FLAG = re.compile(r"(?<![\w-])(--[a-z][a-z0-9-]*)")
_help_cache: dict[str, str] = {}


def help_text(script: str) -> str:
    if script not in _help_cache:
        p = subprocess.run([sys.executable, os.path.join(HERE, script), "--help"], capture_output=True, text=True,
                           timeout=120, cwd=HERE)
        _help_cache[script] = p.stdout + p.stderr
        assert p.returncode == 0, f"{script} --help failed: {p.stderr[-300:]}"
    return _help_cache[script]


def commands():
    out = []
    for rel in DOCS:
        path = os.path.join(ROOT, rel)
        if not os.path.exists(path):
            continue
        text = re.sub(r"\\\n\s*", " ", open(path, encoding="utf-8").read())      # join backslash continuations
        for m in CMD.finditer(text):
            script, rest = m.group(1), m.group(2).split("#")[0]
            out.append((rel, script.replace("strategy_b/", ""), rest.strip()))
    return out


def test_the_docs_contain_commands_to_check():
    cmds = commands()
    assert len(cmds) >= 15
    assert {s for _, s, _ in cmds} >= {"fetch_b_data.py", "b_mvb.py", "run_dev_a.py", "gate_b.py"}


def check_command(rel, script, rest):
    path = os.path.join(HERE, script)
    assert os.path.isfile(path), f"{rel}: `python {script}` does not exist in strategy_b/"
    h = help_text(script)
    for flag in FLAG.findall(rest):
        assert flag in h, f"{rel}: `python {script} ... {flag}` is not a flag of {script} (see its --help)"
    if script == "fetch_b_data.py":
        m = re.search(r"\{([a-z_,]+)\}", h)
        stages = set(m.group(1).split(",")) if m else set()
        assert stages, f"could not read the stage list from fetch_b_data.py --help"   # never check against an empty list
        first = rest.split()[0] if rest.split() else ""
        if first and not first.startswith("-") and not first.startswith("<") and first not in ("|",):
            assert first in stages, f"{rel}: fetch_b_data.py stage `{first}` is not one of {sorted(stages)}"


@pytest.mark.parametrize("rel,script,rest", sorted(set(commands())))
def test_documented_command_matches_the_code(rel, script, rest):
    check_command(rel, script, rest)


def test_the_check_can_fail():
    check_command("x", "fetch_b_data.py", "daily --start 2015-11-01 --end 2023-12-31")          # a good one passes
    with pytest.raises(AssertionError, match="not a flag"):
        check_command("x", "fetch_b_data.py", "daily --strat 2015-11-01")                        # typo'd flag
    with pytest.raises(AssertionError, match="stage `dailyy`"):
        check_command("x", "fetch_b_data.py", "dailyy --start 2015-11-01")                       # typo'd stage
    with pytest.raises(AssertionError, match="does not exist"):
        check_command("x", "no_such_script.py", "--x")
