import importlib.util
import os
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location("sanity", os.path.join(ROOT, "ops", "analytics_sanity.py"))
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)


class T(unittest.TestCase):
    def test_selftest(self):
        self.assertEqual(s.selftest(), 0)

    def test_thresholds(self):
        self.assertEqual(s.compare({"page_view": 1000}, {"page_view": 851}, 1000), [])   # 14.9%
        self.assertEqual(len(s.compare({"page_view": 1000}, {"page_view": 849}, 1000)), 2)  # 15.1% vs both
        self.assertEqual(s.compare({"page_view": 5, "trial_start": 100}, {"page_view": 5, "trial_start": 91}, None), [])
        self.assertEqual(len(s.compare({"page_view": 5, "trial_start": 100}, {"page_view": 5, "trial_start": 89}, None)), 1)

    def test_missing_config_exit_2(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith(("FIREBASE", "POSTHOG", "CLOUDFLARE"))}
        import subprocess, sys
        r = subprocess.run([sys.executable, os.path.join(ROOT, "ops", "analytics_sanity.py")], env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)


if __name__ == "__main__":
    unittest.main()
