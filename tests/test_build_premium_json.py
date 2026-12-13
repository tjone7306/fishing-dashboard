"""python3 -m unittest discover -s tests"""
import datetime as dt
import importlib.util
import os
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location("bpj", os.path.join(ROOT, "scripts", "build_premium_json.py"))
bpj = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bpj)
PHX = dt.timezone(dt.timedelta(hours=-7))
BASE = {"product_name": "b4u.fish web pass", "price_text": "$1.99/year", "price_cents": 199, "trial_days": 7,
        "paid_features": ["3D"], "stripe_price_id": "price_X", "promo": {"active": True, "code": "promo_123",
        "text": "$1 first year", "end": "2026-12-20"}}


class T(unittest.TestCase):
    def test_public_fields_only(self):
        out = bpj.build(BASE, dt.datetime(2026, 12, 13, tzinfo=PHX))
        self.assertTrue(out["site_only"])
        self.assertNotIn("stripe_price_id", out)
        self.assertNotIn("code", out["promo"])  # promotion code id stays server-side
        self.assertEqual(out["promo"], {"active": True, "text": "$1 first year", "end": "2026-12-20"})

    def test_promo_ends(self):
        out = bpj.build(BASE, dt.datetime(2026, 12, 21, tzinfo=PHX))
        self.assertFalse(out["promo"]["active"])
        self.assertEqual(out["promo"]["text"], "")

    def test_refuses_secrets(self):
        with self.assertRaises(SystemExit):
            bpj.build({**BASE, "portal_login_url": "sk_live_abc"})

    def test_leak_guard(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "copperstate-sale.json"), "w").write('{"headline":"20% off tackle"}')
            self.assertEqual(bpj.leak_problems(d), [])
            open(os.path.join(d, "copperstate-sale.json"), "w").write('{"headline":"Web pass $1","url":"https://b4u.fish/paid/pass.html"}')
            self.assertEqual(len(bpj.leak_problems(d)), 1)
            open(os.path.join(d, "index.html"), "w").write('<a id="cst-sale-bar" href="/trial">Try the web pass</a>')
            self.assertEqual(len(bpj.leak_problems(d)), 2)

    def test_repo_is_clean(self):
        self.assertEqual(bpj.leak_problems(ROOT), [])


if __name__ == "__main__":
    unittest.main()
