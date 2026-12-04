#!/usr/bin/env bash
# Set the YT_COOKIE secret on the StoryTune worker.
#
#   ./scripts/set-cookie.sh "SID=...; SSID=...; SAPISID=...; APISID=...; HSID=...; VISITOR_INFO1_LIVE=..."
#
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment.
# The cookie is a signed-in YouTube session: it lifts the "Sign in to confirm
# you're not a bot" check on the player endpoint and the playback block on the
# CDN.
set -euo pipefail

COOKIE="${1:-}"
if [ -z "$COOKIE" ]; then
  echo "usage: $0 \"SID=...; SSID=...; SAPISID=...\"" >&2
  exit 2
fi

cd "$(dirname "$0")/.."
printf '%s' "$COOKIE" | npx wrangler secret put YT_COOKIE
echo
echo "YT_COOKIE set on the worker."
