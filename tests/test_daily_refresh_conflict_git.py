"""End-to-end check of the daily-refresh "Commit if changed" step's rebase-conflict path (finding 3).

Runs the step's real bash, taken from .github/workflows/daily-refresh.yml, in throwaway local git
repos (a bare "origin" plus two clones). Another push makes main move with a conflicting
index.html; the step must abort, reset, re-run a fake refresh.py, and still push this run's new
social report. No network: origin is a local path. Skipped when git or bash is missing.
"""
import json
import os
import shutil
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github" / "workflows" / "daily-refresh.yml"
SOCIAL_FIX = ROOT / "tests" / "fixtures" / "social" / "social_reports_valid.json"
GIT, BASH = shutil.which("git"), shutil.which("bash")

FAKE_REFRESH = """\
import pathlib
p = pathlib.Path("index.html")
p.write_text(p.read_text() + "refreshed\\n")
pathlib.Path(".refresh_commit_msg").write_text("refresh: test\\n")
"""


def commit_step_script():
    wf = WORKFLOW.read_text(encoding="utf-8")
    step = wf[wf.index("      - name: Commit if changed"):]
    step = step[:step.index("\n      - name:", 10)]
    body = step[step.index("        run: |\n") + len("        run: |\n"):]
    return textwrap.dedent(body)


@unittest.skipUnless(GIT and BASH, "git and bash needed")
class ConflictPathKeepsSocialReport(unittest.TestCase):
    def git(self, cwd, *args):
        return subprocess.run([GIT, *args], cwd=cwd, check=True, capture_output=True, text=True,
                              env=self.env).stdout

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.env = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
                    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid",
                    "RUNNER_TEMP": str(self.tmp / "runner-temp"), "TZ": "America/Phoenix"}
        (self.tmp / "runner-temp").mkdir()
        origin, seed = self.tmp / "origin.git", self.tmp / "seed"
        self.git(self.tmp, "init", "-q", "--bare", "-b", "main", str(origin))
        self.git(self.tmp, "init", "-q", "-b", "main", str(seed))
        (seed / "scripts").mkdir()
        (seed / "scripts" / "refresh.py").write_text(FAKE_REFRESH)
        for f in ("keep_social_report.py", "social_reports.py"):
            shutil.copy(ROOT / "scripts" / f, seed / "scripts" / f)
        (seed / "index.html").write_text("base\n")
        for f in ("lakes.json", "guides.json", "tournaments.json", "sitemap.xml"):
            (seed / f).write_text("{}\n")
        (seed / "lake" / "az").mkdir(parents=True)
        (seed / "lake" / "az" / "x.html").write_text("x\n")
        self.git(seed, "add", "-A")
        self.git(seed, "commit", "-qm", "base")
        self.git(seed, "remote", "add", "origin", str(origin))
        self.git(seed, "push", "-q", "origin", "main")
        self.runner, self.other = self.tmp / "runner", self.tmp / "other"
        self.git(self.tmp, "clone", "-q", str(origin), str(self.runner))
        self.git(self.tmp, "clone", "-q", str(origin), str(self.other))
        self.origin = origin

    def test_conflict_retry_pushes_this_runs_social_report(self):
        # This run: refresh changed index.html and the social step wrote a fresh report.
        (self.runner / "index.html").write_text("base\nrunner refresh\n")
        (self.runner / "data").mkdir()
        shutil.copy(SOCIAL_FIX, self.runner / "data" / "social_reports.json")
        (self.runner / ".refresh_commit_msg").write_text("refresh: runner\n")
        # Meanwhile someone else pushed a conflicting index.html to main.
        (self.other / "index.html").write_text("base\nvisitor note\n")
        self.git(self.other, "commit", "-qam", "visitor note")
        self.git(self.other, "push", "-q", "origin", "main")

        r = subprocess.run([BASH, "-c", commit_step_script()], cwd=self.runner, env=self.env,
                           capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("rebase conflict (attempt 1)", r.stdout)
        self.assertIn("keep_social_report: restored", r.stdout)

        main = self.tmp / "check"
        self.git(self.tmp, "clone", "-q", str(self.origin), str(main))
        self.assertEqual((main / "index.html").read_text(), "base\nvisitor note\nrefreshed\n")
        pushed = json.loads((main / "data" / "social_reports.json").read_text())
        self.assertEqual(pushed, json.loads(SOCIAL_FIX.read_text()))

    def test_conflict_retry_without_social_report_pushes_none(self):
        (self.runner / "index.html").write_text("base\nrunner refresh\n")
        (self.runner / ".refresh_commit_msg").write_text("refresh: runner\n")
        (self.other / "index.html").write_text("base\nvisitor note\n")
        self.git(self.other, "commit", "-qam", "visitor note")
        self.git(self.other, "push", "-q", "origin", "main")

        r = subprocess.run([BASH, "-c", commit_step_script()], cwd=self.runner, env=self.env,
                           capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("keep_social_report: no valid social report in this run", r.stdout)
        main = self.tmp / "check"
        self.git(self.tmp, "clone", "-q", str(self.origin), str(main))
        self.assertFalse((main / "data").exists())
        self.assertEqual((main / "index.html").read_text(), "base\nvisitor note\nrefreshed\n")


if __name__ == "__main__":
    unittest.main()
