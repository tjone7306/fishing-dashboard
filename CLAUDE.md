# fishing-dashboard

Separate dashboard project — purpose to be confirmed with Tim. May be related
to b4ufish or may be standalone.

## Workflow

Standard: project lives at `~/dev/fishing-dashboard/`, GitHub is source of
truth via GitHub Desktop, Claude handles git pull/push transparently.

## Cross-Mac context

`~/Library/Mobile Documents/com~apple~CloudDocs/B4U-Shared/Claude-Context/CONTEXT.md`
has the full project portfolio and Tim's working preferences.

## When you open this for the first time

Ask Tim what the current goal of fishing-dashboard is — context wasn't
documented as of 2026-05-06.

## Sale / promo bars: keep the B4UFish app banner in sync (standing rule, Tim, Dec 12 2026)

Whenever b4u.fish shows a sale or promo bar (for example the Copperstate weekend sale bar
#cst-sale-bar in index.html), the B4UFish app must show a matching small banner, and it must
turn off when the site bar ends.

- The app (build 39) reads only https://b4u.fish/copperstate-sale.json
  ({active, percent, headline, holiday, end, url, updated}). It shows the bar when active is
  true, end has not passed, and url is an http(s) link.
- Any change that adds, edits or removes the site sale bar must also run
  python3 scripts/sync_copperstate_sale.py and commit copperstate-sale.json in the same push.
  Check with python3 scripts/sync_copperstate_sale.py --check.
- Safety net: scripts/build_site.sh runs the same sync on the published _site copy at every
  GitHub Pages deploy, so the live JSON follows the site bar even if a commit forgets it.
- The app has no generic promo-banner feed; a non-Copperstate promo would need an app change.
