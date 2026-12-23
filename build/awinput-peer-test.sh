#!/usr/bin/env bash
# macOS CI: AWInput must refuse a peer that is not AW Desktop and must not leak status to it.
# usage: awinput-peer-test.sh <AWInput.app>
set -euo pipefail
app="${1:?usage: awinput-peer-test.sh <AWInput.app>}"
dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/awi.XXXXXX")"; chmod 700 "$dir"
sock="$dir/s"
"$app/Contents/MacOS/AWInput" --socket "$sock" 2>"$dir/log" &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; rm -rf "$dir"' EXIT
for _ in $(seq 1 50); do [ -S "$sock" ] && break; sleep 0.1; done
[ -S "$sock" ] || { echo "FAIL: helper never opened its socket"; cat "$dir/log"; exit 1; }
[ "$(stat -f %Lp "$sock")" = 600 ] || { echo "FAIL: socket is not mode 600"; exit 1; }
for body in '{"verb":"status"}' '{"verb":"request","permission":"screen"}' '{"verb":"selftest","permission":"accessibility"}' '{"verb":"run","script":"id"}'; do
  out="$(printf '%s\n' "$body" | /usr/bin/nc -U "$sock" || true)"
  echo "$out" | grep -q '"error":"unauthorized"' || { echo "FAIL: $body was not rejected as unauthorized: $out"; exit 1; }
  echo "$out" | grep -Eq 'granted|missing|prompted|opened_settings' && { echo "FAIL: response leaked state: $out"; exit 1; }
done
grep -q "rejected: unauthorized peer" "$dir/log" || { echo "FAIL: rejection not logged"; exit 1; }
grep -q "script" "$dir/log" && { echo "FAIL: request content reached the log"; exit 1; }
# A bad private-dir contract must refuse to start.
mkdir "$dir/open"; chmod 777 "$dir/open"
if "$app/Contents/MacOS/AWInput" --socket "$dir/open/s" 2>/dev/null; then echo "FAIL: started in a world-writable dir"; exit 1; fi
echo "awinput peer test OK"
