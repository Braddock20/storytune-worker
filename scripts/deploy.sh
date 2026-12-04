#!/usr/bin/env bash
# Deploy the StoryTune worker to Cloudflare via the REST API (no wrangler needed).
#
#   CF_API_TOKEN=... CF_ACCOUNT_ID=... ./scripts/deploy.sh [script-name] [hostname]
#
# Optional environment variables:
#   YT_COOKIE      - YouTube cookie header used for the player endpoint
#   RESOLVER_BASE  - Piped/Invidious instance used as a fallback audio resolver
#   PUBLIC_ORIGIN  - public base url advertised by the API index
set -euo pipefail

SCRIPT_NAME="${1:-storytune}"
HOSTNAME="${2:-music.gemi.name.ng}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${ROOT}/src/worker.js"

: "${CF_API_TOKEN:?CF_API_TOKEN is required}"
: "${CF_ACCOUNT_ID:?CF_ACCOUNT_ID is required}"

API="https://api.cloudflare.com/client/v4"
AUTH=(-H "Authorization: Bearer ${CF_API_TOKEN}")

echo "==> deploying ${SCRIPT_NAME}"
metadata='{"main_module":"worker.js","compatibility_date":"2025-05-05","usage_model":"standard","bindings":[]}'
if [ -n "${YT_COOKIE:-}" ]; then
  metadata='{"main_module":"worker.js","compatibility_date":"2025-05-05","usage_model":"standard","bindings":[{"type":"secret_text","name":"YT_COOKIE"}]}'
fi

http_code=$(curl -s -o /tmp/st_deploy.json -w '%{http_code}' -X PUT   "${API}/accounts/${CF_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}"   "${AUTH[@]}"   --form "metadata=${metadata};type=application/json"   --form "worker.js=@${SRC};type=application/javascript")

if [ "${http_code}" != "200" ]; then
  echo "deploy failed (HTTP ${http_code})"; cat /tmp/st_deploy.json; exit 1
fi
echo "    script uploaded"

echo "==> secrets"
if [ -n "${YT_COOKIE:-}" ]; then
  curl -s -X PUT "${API}/accounts/${CF_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}/secrets"     "${AUTH[@]}" -H "Content-Type: application/json"     --data-binary "$(python3 -c 'import json,os,sys;print(json.dumps({"name":"YT_COOKIE","text":os.environ["YT_COOKIE"],"type":"secret_text"}))')"     > /dev/null && echo "    YT_COOKIE set"
fi
if [ -n "${RESOLVER_BASE:-}" ]; then
  curl -s -X PUT "${API}/accounts/${CF_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}/secrets"     "${AUTH[@]}" -H "Content-Type: application/json"     --data-binary "$(python3 -c 'import json,os;print(json.dumps({"name":"RESOLVER_BASE","text":os.environ["RESOLVER_BASE"],"type":"secret_text"}))')"     > /dev/null && echo "    RESOLVER_BASE set"
fi
if [ -n "${PUBLIC_ORIGIN:-}" ]; then
  curl -s -X PUT "${API}/accounts/${CF_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}/secrets"     "${AUTH[@]}" -H "Content-Type: application/json"     --data-binary "$(python3 -c 'import json,os;print(json.dumps({"name":"PUBLIC_ORIGIN","text":os.environ["PUBLIC_ORIGIN"],"type":"secret_text"}))')"     > /dev/null && echo "    PUBLIC_ORIGIN set"
fi

if [ -n "${HOSTNAME}" ]; then
  echo "==> route ${HOSTNAME}/* -> ${SCRIPT_NAME}"
  zone_id=$(curl -s "${API}/zones?name=${HOSTNAME}" "${AUTH[@]}" | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d.get("result") or [{}])[0].get("id",""))')
  if [ -z "${zone_id}" ]; then
    root=$(echo "${HOSTNAME}" | awk -F. '{print $(NF-1)".$(NF)"}.name.ng")
    zone_id=$(curl -s "${API}/zones?name=${root}" "${AUTH[@]}" | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d.get("result") or [{}])[0].get("id",""))')
  fi
  if [ -n "${zone_id}" ]; then
    curl -s -X PUT "${API}/zones/${zone_id}/workers/routes" "${AUTH[@]}" -H "Content-Type: application/json"       --data "{\"pattern\":\"${HOSTNAME}/*\",\"script\":\"${SCRIPT_NAME}\"}" | head -c 300
    echo
  else
    echo "    zone not found for ${HOSTNAME}, skipping route"
  fi
fi

echo "==> done"
