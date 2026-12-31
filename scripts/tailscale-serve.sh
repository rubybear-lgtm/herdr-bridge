#!/usr/bin/env bash
# Publish herdr-bridge to the tailnet only (HTTPS 8445 -> loopback bridge).
# NEVER use --funnel / `tailscale funnel` for this service: that would expose
# a local coding-agent control plane to the public internet. The bridge must
# stay reachable only by authenticated tailnet members, and the bearer token
# is still required on every request.
set -euo pipefail

echo "WARNING: tailnet-only Serve. Never run 'tailscale funnel' for herdr-bridge." >&2
port="${HERDR_BRIDGE_PORT:-7717}"
tailscale serve --bg --https=8445 "http://127.0.0.1:${port}"
echo "herdr-bridge published (tailnet only): https://\$(tailscale status --json | jq -r '.Self.DNSName')8445/mcp"
tailscale serve status
