#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

if [[ -z "${AGENT_API_KEY:-}" ]]; then
  AGENT_API_KEY="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
fi
export AGENT_API_KEY
export INTERNAL_API_KEY="${INTERNAL_API_KEY:-$AGENT_API_KEY}"
export INTERNAL_API_TOKEN="${INTERNAL_API_TOKEN:-$AGENT_API_KEY}"

pids=()
cleanup() {
  trap - EXIT INT TERM
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

pnpm --filter @flowmind/api dev > /tmp/flowmind-api.log 2>&1 & pids+=("$!")
(
  cd packages/agent-runtime
  exec python3 -m uvicorn src.main:app --host 127.0.0.1 --port 8001
) > /tmp/flowmind-agent.log 2>&1 & pids+=("$!")
pnpm --filter @flowmind/web dev --port "${WEB_PORT:-3000}" > /tmp/flowmind-web.log 2>&1 & pids+=("$!")

wait -n "${pids[@]}"
