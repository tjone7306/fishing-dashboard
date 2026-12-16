"""Finding 3 (AGY web review, Dec 15 2026): the daily-refresh rebase-conflict path keeps that run's
new social report instead of throwing it away. Offline; uses the saved schema-v1 fixture only."""
import contextlib
import io
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import keep_social_report as ksr  # noqa: E402

SOCIAL_FIX = ROOT / "tests" / "fixtures" / "social" / "social_reports_valid.json"
WORKFLOW = ROOT / ".github" / "workflows" / "daily-refresh.yml"


class KeepSocialReportTests(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.d)
        self.data = self.d / "data" / "social_reports.json"
        self.keep = self.d / "tmp" / "keep.json"

    def doc(self, generated):
        doc = json.loads(SOCIAL_FIX.read_text(encoding="utf-8"))
        doc["generated"] = generated
        return doc

    def put(self, path, doc):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(doc if isinstance(doc, str) else json.dumps(doc), encoding="utf-8")

    def gen(self):
        return json.loads(self.data.read_text(encoding="utf-8"))["generated"]

    def test_fixture_is_valid(self):
        self.assertIsNotNone(ksr.sr.load_previous(SOCIAL_FIX))

    def test_default_path_is_the_published_file(self):
        self.assertEqual(ksr.DATA, ROOT / "data" / "social_reports.json")

    def test_new_report_survives_reset_when_main_has_none(self):
        self.put(self.data, self.doc("2026-12-15T20:00:00Z"))
        self.assertIn("kept", ksr.save(self.keep, self.data))
        self.data.unlink()  # git reset --hard origin/main (feature just turned on: main has no file yet)
        self.assertIn("restored", ksr.restore(self.keep, self.data))
        self.assertEqual(self.gen(), "2026-12-15T20:00:00Z")

    def test_newer_report_replaces_older_main_copy(self):
        self.put(self.data, self.doc("2026-12-15T20:00:00Z"))
        ksr.save(self.keep, self.data)
        self.put(self.data, self.doc("2026-12-14T19:00:00Z"))
        self.assertIn("restored", ksr.restore(self.keep, self.data))
        self.assertEqual(self.gen(), "2026-12-15T20:00:00Z")
        self.assertFalse(self.data.with_name(self.data.name + ".keep-tmp").exists())

    def test_main_same_or_newer_wins(self):
        for main_gen in ("2026-12-15T20:00:00Z", "2026-12-16T01:00:00Z"):
            self.put(self.data, self.doc("2026-12-15T20:00:00Z"))
            ksr.save(self.keep, self.data)
            self.put(self.data, self.doc(main_gen))
            self.assertIn("dropped", ksr.restore(self.keep, self.data))
            self.assertEqual(self.gen(), main_gen)

    def test_invalid_main_copy_is_replaced_by_valid_kept_one(self):
        self.put(self.data, self.doc("2026-12-15T20:00:00Z"))
        ksr.save(self.keep, self.data)
        self.put(self.data, "{broken")
        ksr.restore(self.keep, self.data)
        self.assertEqual(self.gen(), "2026-12-15T20:00:00Z")

    def test_feature_off_is_a_noop(self):
        self.assertIn("nothing kept", ksr.save(self.keep, self.data))
        self.assertFalse(self.keep.exists())
        self.assertIn("stays", ksr.restore(self.keep, self.data))
        self.assertFalse(self.data.exists())
        self.assertFalse(self.data.parent.exists())

    def test_invalid_report_is_never_kept_or_restored(self):
        self.put(self.data, "{not json")
        ksr.save(self.keep, self.data)
        self.assertFalse(self.keep.exists())
        self.put(self.keep, {"schema_version": 99})
        self.data.unlink()
        ksr.restore(self.keep, self.data)
        self.assertFalse(self.data.exists())

    def test_stale_keep_from_earlier_attempt_is_cleared(self):
        self.put(self.keep, self.doc("2026-12-15T20:00:00Z"))
        ksr.save(self.keep, self.data)  # this attempt has no report
        self.assertFalse(self.keep.exists())

    def test_cli_never_fails(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(ksr.main([]), 0)
            self.assertEqual(ksr.main(["bogus", "x"]), 0)
            self.assertEqual(ksr.main(["restore", str(self.d / "missing.json")]), 0)
            self.assertEqual(ksr.main(["save", str(self.d / "no-such-dir" / "\0bad")]), 0)
        self.assertIn("keep_social_report:", out.getvalue())

    def test_workflow_conflict_path_saves_before_reset_and_restores_after_refresh(self):
        wf = WORKFLOW.read_text(encoding="utf-8")
        block = wf[wf.index('echo "rebase conflict (attempt $i)'):]
        block = block[:block.index("if ! commit_refresh; then")]
        order = ["git rebase --abort || true",
                 'python3 scripts/keep_social_report.py save "$keep" || true',
                 "git reset --hard origin/main",
                 "python3 scripts/refresh.py",
                 'python3 scripts/keep_social_report.py restore "$keep" || true']
        pos = [block.index(s) for s in order]
        self.assertEqual(pos, sorted(pos))
        self.assertIn('keep="${RUNNER_TEMP:-/tmp}/social_reports.keep.json"', block)
        # Still only staged when it exists, so with the feature off nothing new is committed.
        self.assertIn("if [ -e data/social_reports.json ]; then git add -A -- data/social_reports.json; fi", wf)


if __name__ == "__main__":
    unittest.main()
