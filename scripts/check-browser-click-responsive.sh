#!/usr/bin/env bash
set -euo pipefail
if [ "$(uname -s)" != Linux ]; then echo "This browser fixture runs on Boat Linux only" >&2; exit 1; fi
cd "$(dirname "$0")/.."
BROWSER="$(command -v chromium || command -v chromium-browser || command -v google-chrome || true)"
if [ -z "$BROWSER" ]; then echo 'Chromium is required' >&2; exit 1; fi
SCRATCH="$(mktemp -d)"
python3 -u -c 'import http.server,sys; s=http.server.ThreadingHTTPServer(("127.0.0.1",0),http.server.SimpleHTTPRequestHandler); open(sys.argv[1],"w").write(str(s.server_port)); s.serve_forever()' "$SCRATCH/port" > "$SCRATCH/server.log" 2>&1 &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true; rm -rf "$SCRATCH"' EXIT
for i in {1..30}; do [ -s "$SCRATCH/port" ] && break; kill -0 "$SERVER_PID"; sleep 0.2; done
PORT="$(cat "$SCRATCH/port")"
timeout 60 "$BROWSER" --headless --no-sandbox --disable-gpu --disable-dev-shm-usage --user-data-dir="$SCRATCH/profile" --virtual-time-budget=6000 --dump-dom "http://127.0.0.1:$PORT/apps/server/src/agentBrowser/stripe-sticky-parent.fixture.html" > "$SCRATCH/result" 2> "$SCRATCH/error" || { cat "$SCRATCH/error" >&2; exit 1; }
if ! grep -q '<output id="result">PASS</output>' "$SCRATCH/result"; then cat "$SCRATCH/result" >&2; exit 1; fi
echo 'Stripe-style sticky footer fixture passed.'
