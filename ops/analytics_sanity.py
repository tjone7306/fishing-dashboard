#!/usr/bin/env python3
"""Daily analytics sanity check for the b4u.fish paid pages (runs on the Mac mini, NOT GitHub Actions).

Compares yesterday's (America/Phoenix) counts across the three stores:
  * Firebase (Firestore collection paid_events, canonical): page_view count + per-event counts
  * PostHog (HogQL query API): same counts
  * Cloudflare Web Analytics (GraphQL rumPageloadEventsAdaptiveGroups): pageviews only
Flags a pageview gap over 15% between any two sources, or an event gap over 10% between Firebase
and PostHog for any event name. Exit 0 = OK, 1 = gaps found, 2 = config/fetch error.

Config from the environment (see .env.example; nothing secret is stored in the repo):
  FIREBASE_PROJECT_ID, FIREBASE_ACCESS_TOKEN (e.g. `gcloud auth print-access-token` for a read-only
  service account), POSTHOG_HOST, POSTHOG_PROJECT_ID, POSTHOG_PERSONAL_API_KEY,
  CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WEB_ANALYTICS_SITE_TAG
Usage:
  python3 ops/analytics_sanity.py [--day YYYY-MM-DD] [--json]
  python3 ops/analytics_sanity.py --selftest      # offline check of the comparison logic
launchd: ops/com.b4ufish.analytics-sanity.plist (6:00 AM, drafted, not loaded).
"""
import argparse
import datetime as dt
import json
import os
import sys
import urllib.request

PHX = dt.timezone(dt.timedelta(hours=-7))
EVENTS = ["page_view", "lake_open", "cta_click", "scroll_depth", "time_bucket", "trial_start",
          "trial_verified", "paywall_view", "checkout_start", "paid"]
PV_GAP, EVENT_GAP = 0.15, 0.10


def gap(a, b):
    """Relative gap between two counts (0..1), relative to the larger. Both 0 -> 0."""
    hi = max(a, b)
    return 0.0 if hi == 0 else abs(a - b) / hi


def compare(fb, ph, cf_pageviews):
    """fb/ph: {event: count}. Returns list of problem strings."""
    probs = []
    pv = {"firebase": fb.get("page_view", 0), "posthog": ph.get("page_view", 0)}
    if cf_pageviews is not None:
        pv["cloudflare"] = cf_pageviews
    names = sorted(pv)
    for i in range(len(names)):
        for j in range(i + 1, len(names)):
            g = gap(pv[names[i]], pv[names[j]])
            if g > PV_GAP:
                probs.append(f"pageview gap {g:.0%} {names[i]}={pv[names[i]]} vs {names[j]}={pv[names[j]]} (>15%)")
    for ev in EVENTS:
        if ev == "page_view":
            continue
        a, b = fb.get(ev, 0), ph.get(ev, 0)
        g = gap(a, b)
        if g > EVENT_GAP and max(a, b) >= 5:  # ignore noise on tiny counts
            probs.append(f"event gap {g:.0%} for {ev}: firebase={a} posthog={b} (>10%)")
    return probs


def _post(url, body, headers):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json", **headers})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def firebase_counts(day):
    proj, tok = os.environ["FIREBASE_PROJECT_ID"], os.environ["FIREBASE_ACCESS_TOKEN"]
    url = f"https://firestore.googleapis.com/v1/projects/{proj}/databases/(default)/documents:runAggregationQuery"
    out = {}
    for ev in EVENTS:
        q = {"structuredAggregationQuery": {"structuredQuery": {"from": [{"collectionId": "paid_events"}], "where": {
            "compositeFilter": {"op": "AND", "filters": [
                {"fieldFilter": {"field": {"fieldPath": "day"}, "op": "EQUAL", "value": {"stringValue": day}}},
                {"fieldFilter": {"field": {"fieldPath": "name"}, "op": "EQUAL", "value": {"stringValue": ev}}}]}}},
            "aggregations": [{"alias": "n", "count": {}}]}}
        res = _post(url, q, {"Authorization": "Bearer " + tok})
        out[ev] = int(res[0]["result"]["aggregateFields"]["n"]["integerValue"])
    return out


def posthog_counts(day):
    host = os.environ.get("POSTHOG_HOST", "https://us.i.posthog.com").replace(".i.posthog", ".posthog")
    url = f"{host}/api/projects/{os.environ['POSTHOG_PROJECT_ID']}/query/"
    hogql = ("SELECT event, count() FROM events WHERE properties.day = {day} AND event IN {evs} GROUP BY event")
    body = {"query": {"kind": "HogQLQuery", "query": hogql, "values": {"day": day, "evs": EVENTS}}}
    res = _post(url, body, {"Authorization": "Bearer " + os.environ["POSTHOG_PERSONAL_API_KEY"]})
    return {row[0]: int(row[1]) for row in res.get("results", [])}


def cloudflare_pageviews(day):
    if not os.environ.get("CLOUDFLARE_API_TOKEN"):
        return None
    q = """query($acct:String!,$tag:String!,$start:Time!,$end:Time!){viewer{accounts(filter:{accountTag:$acct}){
      rumPageloadEventsAdaptiveGroups(limit:1,filter:{siteTag:$tag,datetime_geq:$start,datetime_lt:$end,requestPath_like:"/paid/%"}){count}}}}"""
    start = dt.datetime.fromisoformat(day + "T00:00:00-07:00")
    v = {"acct": os.environ["CLOUDFLARE_ACCOUNT_ID"], "tag": os.environ["CLOUDFLARE_WEB_ANALYTICS_SITE_TAG"],
         "start": start.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
         "end": (start + dt.timedelta(days=1)).astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")}
    res = _post("https://api.cloudflare.com/client/v4/graphql", {"query": q, "variables": v},
                {"Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"]})
    groups = res["data"]["viewer"]["accounts"][0]["rumPageloadEventsAdaptiveGroups"]
    return int(groups[0]["count"]) if groups else 0


def selftest():
    assert gap(100, 85) == 0.15 and gap(0, 0) == 0
    assert compare({"page_view": 100}, {"page_view": 90}, 95) == []
    p = compare({"page_view": 100}, {"page_view": 80}, 100)
    assert len(p) == 2 and all("pageview gap" in x for x in p), p
    p = compare({"page_view": 10, "lake_open": 50}, {"page_view": 10, "lake_open": 40}, None)
    assert p == ["event gap 20% for lake_open: firebase=50 posthog=40 (>10%)"], p
    assert compare({"page_view": 1, "paid": 2}, {"page_view": 1, "paid": 0}, None) == []  # tiny counts ignored
    assert compare({"page_view": 100, "paid": 10}, {"page_view": 100, "paid": 9}, 100) == []  # exactly 10% is OK
    print("selftest OK")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--day", default=(dt.datetime.now(PHX).date() - dt.timedelta(days=1)).isoformat())
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    try:
        fb, ph, cf = firebase_counts(a.day), posthog_counts(a.day), cloudflare_pageviews(a.day)
    except KeyError as e:
        print(f"missing config: {e}", file=sys.stderr)
        return 2
    except Exception as e:  # network / API error: report, don't crash launchd
        print(f"fetch error: {type(e).__name__}", file=sys.stderr)
        return 2
    probs = compare(fb, ph, cf)
    report = {"day": a.day, "firebase": fb, "posthog": ph, "cloudflare_pageviews": cf, "problems": probs}
    print(json.dumps(report, indent=1) if a.json else
          f"{a.day}: pageviews fb={fb.get('page_view', 0)} ph={ph.get('page_view', 0)} cf={cf} -> " + ("OK" if not probs else "; ".join(probs)))
    return 1 if probs else 0


if __name__ == "__main__":
    sys.exit(main())
