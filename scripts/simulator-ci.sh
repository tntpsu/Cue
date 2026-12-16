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
  sim_pid=
  dev_pid=
  pkill -f evenhub-simulator 2>/dev/null || true
  sleep 1
}
trap 'cleanup; rm -rf "$logs"' EXIT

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

start_stack() {
  local mode="$1"
  if curl -fsS --max-time 1 "$dev_url" >/dev/null 2>&1 ||
     curl -fsS --max-time 1 "http://127.0.0.1:$sim_port/api/ping" >/dev/null 2>&1; then
    printf 'Dev server or simulator port already in use.\n' >&2
    exit 1
  fi
  node node_modules/vite/bin/vite.js --mode "$mode" --strictPort >"$logs/vite-$mode" 2>&1 &
  dev_pid=$!
  wait_for_http "$dev_url" "$dev_pid" "$logs/vite-$mode"
  local sim
  sim="$(node -p 'require.resolve("@evenrealities/sim-" + process.platform + "-" + process.arch + "/bin/evenhub-simulator")')"
  "$sim" --automation-port "$sim_port" "$dev_url" >"$logs/sim-$mode" 2>&1 &
  sim_pid=$!
  wait_for_http "http://127.0.0.1:$sim_port/api/ping" "$sim_pid" "$logs/sim-$mode"
}

# Phase 1: mock UX (labels off, no Worker) — existing 7 checks.
printf '== Phase 1: mock UX regression (development mode) ==\n'
start_stack development
npm run test:e2e:mock
cleanup

# Phase 2: speaker features via mocked diarized Worker fixtures.
printf '== Phase 2: speaker regression (simulator-test mode) ==\n'
start_stack simulator-test
CUE_E2E_REQUIRE_SPEAKERS=1 npm run test:e2e:speakers
# leave cleanup to trap
