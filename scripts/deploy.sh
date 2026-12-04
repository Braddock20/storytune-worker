#!/usr/bin/env bash
# Deploy the StoryTune worker to Cloudflare.
#
#   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... ./scripts/deploy.sh [script-name]
#
# Uses wrangler, which is the supported path for ES module workers: the
# multipart REST upload expects a classic service-worker script and rejects
# the "export default" syntax.
#
# Optional environment variables:
#   YT_COOKIE      - YouTube cookie header (lifts the bot check entirely)
#   RESOLVER_BASE  - Piped/Invidious base url used as a fallback resolver
set -euo pipefail

SCRIPT_NAME="${1:-storytune}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"

export CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID

cd "${ROOT}"

if [ ! -d node_modules ]; then
  echo "==> installing dependencies"
  npm install --no-audit --no-fund
fi

echo "==> deploying ${SCRIPT_NAME}"
npx wrangler deploy

for SECRET in YT_COOKIE RESOLVER_BASE; do
  VALUE="${!SECRET:-}"
  if [ -n "${VALUE}" ]; then
    echo "==> setting secret ${SECRET}"
    printf '%s' "${VALUE}" | npx wrangler secret put "${SECRET}"
  fi
done

echo "==> done"
echo "    https://storytune.talesapi.workers.dev"
echo "    https://music.gemi.name.ng"
