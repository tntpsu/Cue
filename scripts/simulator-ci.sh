#!/usr/bin/env bash
set -euo pipefail

dev_url=http://localhost:5176
sim_port=9897
logs="$(mktemp -d)"
dev_pid=
sim_pid=
cleanup() {
  [[ -z "$sim_pid" ]] || kill "$sim_pid" 2>/dev/null || true
  [[ -z "$dev_pid" ]] || kill "$dev_pid" 2>/dev/null || true
  rm -rf "$logs"
}
trap cleanup EXIT

wait_for_http() {
  local url="$1" pid="$2" logfile="$3"
  for ((i=0; i<120; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    if curl -fsS --max-time 1 "$url" >/dev/null 2>&1; then return 0; fi
    sleep 0.25
  done
  printf 'Process did not start: %s\n' "$url" >&2
  sed -n '1,120p' "$logfile" >&2
  return 1
}

if curl -fsS --max-time 1 "$dev_url" >/dev/null 2>&1 ||
   curl -fsS --max-time 1 "http://127.0.0.1:$sim_port/api/ping" >/dev/null 2>&1; then
  printf 'Dev server or simulator port already in use.\n' >&2
  exit 1
fi
node node_modules/vite/bin/vite.js --mode simulator-test --strictPort >"$logs/vite" 2>&1 &
dev_pid=$!
wait_for_http "$dev_url" "$dev_pid" "$logs/vite"
sim="$(node -p 'require.resolve("@evenrealities/sim-" + process.platform + "-" + process.arch + "/bin/evenhub-simulator")')"
"$sim" --automation-port "$sim_port" "$dev_url" >"$logs/sim" 2>&1 &
sim_pid=$!
wait_for_http "http://127.0.0.1:$sim_port/api/ping" "$sim_pid" "$logs/sim"
npm run test:e2e
