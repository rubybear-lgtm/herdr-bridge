#!/usr/bin/env bash
# Live smoke test against a real herdr-bridge + real herdr server.
# Gated: runs only when HERDR_BRIDGE_LIVE_SMOKE=1.
# HERDR_BRIDGE_SMOKE_CWD must be under HERDR_BRIDGE_ROOTS on the bridge.
set -euo pipefail

if [ "${HERDR_BRIDGE_LIVE_SMOKE:-}" != "1" ]; then
  echo "skip: set HERDR_BRIDGE_LIVE_SMOKE=1 to run the live smoke test"
  exit 0
fi

TOKEN="${HERDR_BRIDGE_TOKEN:-}"
if [ -z "$TOKEN" ]; then
  TOKEN_FILE="${HERDR_BRIDGE_TOKEN_FILE:-$HOME/.local/state/herdr-bridge/token}"
  TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE" 2>/dev/null || true)"
fi
if [ -z "$TOKEN" ]; then
  echo "smoke-live: no token (set HERDR_BRIDGE_TOKEN or HERDR_BRIDGE_TOKEN_FILE)" >&2
  exit 1
fi

BASE="${HERDR_BRIDGE_URL:-http://127.0.0.1:7717}"
BASE="${BASE%/}"
SMOKE_CWD="${HERDR_BRIDGE_SMOKE_CWD:-$PWD}"
MARKER="HERDR_BRIDGE_LIVE_SMOKE_OK"

SESSION_ID=""
BODY_FILE="$(mktemp)"
PAYLOAD_FILE="$(mktemp)"
cleanup() {
  if [ -n "$SESSION_ID" ]; then
    curl -s -X DELETE "$BASE/v1/sessions/$SESSION_ID" \
      -H "Authorization: Bearer $TOKEN" >/dev/null 2>&1 || true
  fi
  rm -f "$BODY_FILE" "$PAYLOAD_FILE"
}
trap cleanup EXIT

python3 - "$PAYLOAD_FILE" "$SMOKE_CWD" <<'PY'
import json, sys
payload = {
    "kind": "omp",
    "mode": "plain",
    "label": "hb-live-smoke",
    "cwd": sys.argv[2],
    "timeoutMs": 600000,
    "task": "Reply with exactly this text and nothing else: HERDR_BRIDGE_LIVE_SMOKE_OK",
}
with open(sys.argv[1], "w") as f:
    json.dump(payload, f)
PY

STATUS="$(curl -s -o "$BODY_FILE" -w '%{http_code}' -X POST "$BASE/v1/sessions" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  --data @"$PAYLOAD_FILE")"
cat "$BODY_FILE"
echo
SESSION_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("id",""))' "$BODY_FILE")"
BLOCKED="$(python3 -c 'import json,sys; print("true" if json.load(open(sys.argv[1])).get("blocked") else "false")' "$BODY_FILE")"

if [ "$STATUS" != "201" ] && [ "$STATUS" != "202" ] && [ "$STATUS" != "200" ]; then
  echo "smoke-live: create failed with HTTP $STATUS" >&2
  exit 1
fi

if [ "$BLOCKED" = "true" ]; then
  echo "smoke-live: session blocked at startup; output:"
  curl -s "$BASE/v1/sessions/$SESSION_ID/output?lines=120" \
    -H "Authorization: Bearer $TOKEN"
  echo
  exit 1
fi

printf '%s' '{"timeoutMs":300000}' > "$PAYLOAD_FILE"
curl -s -X POST "$BASE/v1/sessions/$SESSION_ID/wait" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  --data @"$PAYLOAD_FILE" >/dev/null

curl -s "$BASE/v1/sessions/$SESSION_ID/output?lines=120" \
  -H "Authorization: Bearer $TOKEN" -o "$BODY_FILE"

python3 - "$BODY_FILE" "$MARKER" <<'PY'
import json, sys
text = json.load(open(sys.argv[1])).get("text", "")
marker = sys.argv[2]
if not any(line.strip() == marker for line in text.splitlines()):
    print(text)
    print(f"smoke-live: marker {marker!r} not found as a standalone line", file=sys.stderr)
    sys.exit(1)
PY

echo "PASS: live smoke marker round-trip ok"
