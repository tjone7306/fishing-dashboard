#!/usr/bin/env python3
"""Carry this run's Dock Talk social report across the daily-refresh rebase-conflict retry.

When `git rebase origin/main` conflicts, .github/workflows/daily-refresh.yml aborts, resets to
origin/main and re-runs scripts/refresh.py. That reset used to throw away the social report this
run had just built (one extra round of YouTube + LLM calls in the next slot). The workflow now does:

  python3 scripts/keep_social_report.py save    "$RUNNER_TEMP/social_reports.keep.json"   # before the reset
  python3 scripts/keep_social_report.py restore "$RUNNER_TEMP/social_reports.keep.json"   # after refresh.py

`save` copies data/social_reports.json aside when it is a valid schema-v1 report.
`restore` puts it back only when it is still valid and strictly newer (by `generated`) than the
copy on the latest main, so a newer report another run pushed is never replaced by an older one.
Both always exit 0 and print one line; no network, no secrets. With the feature off
(SOCIAL_REPORTS_ENABLED unset) there is no data/social_reports.json, so both are no-ops.
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import social_reports as sr  # noqa: E402

DATA = sr.OUT


def _generated(doc):
    try:
        return sr.parse_time(doc["generated"])
    except Exception:  # noqa: BLE001 - malformed time = treat as unknown
        return None


def save(keep: Path, data: Path = DATA) -> str:
    keep.unlink(missing_ok=True)
    if sr.load_previous(data) is None:
        return "no valid social report in this run; nothing kept"
    keep.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(data, keep)
    return f"kept this run's social report ({keep.name})"


def restore(keep: Path, data: Path = DATA) -> str:
    mine = sr.load_previous(keep)
    if mine is None:
        return "no kept social report; main's copy stays"
    theirs = sr.load_previous(data)
    t_mine = _generated(mine)
    t_theirs = _generated(theirs) if theirs is not None else None
    if theirs is not None and (t_mine is None or (t_theirs is not None and t_theirs >= t_mine)):
        return "main already has the same or a newer social report; kept copy dropped"
    data.parent.mkdir(parents=True, exist_ok=True)
    tmp = data.with_name(data.name + ".keep-tmp")
    shutil.copyfile(keep, tmp)
    tmp.replace(data)
    return "restored this run's social report on top of latest main"


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if len(argv) != 2 or argv[0] not in ("save", "restore"):
        print("usage: keep_social_report.py save|restore <path>")
        return 0
    try:
        msg = (save if argv[0] == "save" else restore)(Path(argv[1]))
    except Exception as e:  # noqa: BLE001 - never fail the refresh
        msg = f"{argv[0]} skipped ({type(e).__name__})"
    print(f"keep_social_report: {msg}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
