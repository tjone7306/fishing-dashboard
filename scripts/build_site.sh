#!/usr/bin/env bash
# Build the GitHub Pages artifact directory `_site` from the repo root.
# Called by .github/workflows/pages.yml; also runnable locally for testing:
#   bash scripts/build_site.sh            # builds ./_site, prints the content hash
#
# 1. Copies only publishable files (no repo tooling, docs, Netlify config, Python, etc.).
# 2. Writes a deterministic content hash to _site/deployed-hash.txt:
#    sha256 over the sorted list of "<sha256>  <path>" lines for every file in _site
#    (excluding deployed-hash.txt itself). Not a dotfile on purpose:
#    actions/upload-pages-artifact drops hidden files.
# Prints the hash as the last line of stdout.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

rm -rf _site
mkdir _site

rsync -a \
  --exclude='.git' \
  --exclude='.github' \
  --exclude='scripts' \
  --exclude='docs' \
  --exclude='netlify' \
  --exclude='netlify.toml' \
  --exclude='CLAUDE.md' \
  --exclude='.gitignore' \
  --exclude='*.md' \
  --exclude='*.py' \
  --exclude='.DS_Store' \
  --exclude='.env*' \
  --exclude='paid/vendor/three-LICENSE.txt' \
  --exclude='.gen-dump' \
  --exclude='__pycache__' \
  --exclude='_site' \
  --exclude='node_modules' \
  --exclude='package.json' \
  --exclude='package-lock.json' \
  --exclude='worker' \
  --exclude='tools' \
  --exclude='tests' \
  --exclude='ops' \
  --exclude='paid/test' \
  --exclude='paid/topo' \
  --exclude='premium.config.json' \
  ./ _site/

# Sale bar -> app banner sync (Tim's standing rule, Dec 12 2026): the published
# copperstate-sale.json, which the B4UFish app reads, mirrors the #cst-sale-bar in index.html.
# Active while the bar is present and before its data-ends; active false once the bar is
# removed or its end has passed (the next deploy after that, e.g. a daily refresh).
python3 scripts/sync_copperstate_sale.py --site-dir _site

# Web pass (paid tier, branch web/paid-tier): premium.json is SITE ONLY (the iOS app never reads it).
python3 scripts/build_premium_json.py --site-dir _site

# "Anglers heading here" line on the lake pages (docs/SOCIAL-COUNTS.md): adds the script hook only when
# PAID_CONFIG.SOCIAL_PLANS is true; with the shipped false it changes nothing.
python3 scripts/anglers_hook.py --site-dir _site

# Legacy paid pages (b4u.fish is free for everyone): replace published /paid/*.html with
# lightweight static redirects to the homepage while keeping repo-root paid/*.html intact
# for the paid/test/ unit tests.
mkdir -p _site/paid
for p in index.html pass.html 3d.html bite.html terms.html; do
  cat > "_site/paid/$p" <<'EOF'
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="robots" content="noindex,nofollow" />
<meta http-equiv="refresh" content="0; url=https://b4u.fish/" />
<link rel="canonical" href="https://b4u.fish/" />
<title>b4u.fish</title>
<script>location.replace('https://b4u.fish/');</script>
</head>
<body>
<p>b4u.fish is free for everyone. <a href="https://b4u.fish/">Go to b4u.fish</a>.</p>
</body>
</html>
EOF
done

if command -v sha256sum >/dev/null 2>&1; then
  sha() { sha256sum "$@"; }
else
  sha() { shasum -a 256 "$@"; }
fi

hash="$(
  cd _site
  find . -type f ! -path './deployed-hash.txt' | LC_ALL=C sort | while IFS= read -r f; do
    printf '%s  %s\n' "$(sha "$f" | cut -d' ' -f1)" "$f"
  done | sha | cut -d' ' -f1
)"

printf '%s\n' "$hash" > _site/deployed-hash.txt
echo "$hash"
