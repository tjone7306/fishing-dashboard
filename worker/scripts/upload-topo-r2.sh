#!/usr/bin/env bash
# Upload paid/topo/* to the private R2 bucket the Worker serves from. NOT RUN by Claude.
# Needs: wrangler login (Tim's Cloudflare account) and the bucket created:
#   npx wrangler r2 bucket create b4ufish-topo
set -euo pipefail
cd "$(dirname "$0")/../.."
BUCKET="${BUCKET:-b4ufish-topo}"
find paid/topo -type f | while read -r f; do
  key="${f#paid/topo/}"
  case "$f" in
    *.json) ct=application/json ;; *.webp) ct=image/webp ;; *.png) ct=image/png ;; *) ct=application/octet-stream ;;
  esac
  npx wrangler r2 object put "$BUCKET/$key" --file "$f" --content-type "$ct" --remote
done
