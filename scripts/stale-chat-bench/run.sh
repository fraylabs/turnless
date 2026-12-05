#!/usr/bin/env bash
# Stale-chat open bench on a Linux box (Boat). Synthetic data only.
# Exit 0 = every stale/fresh thread showed its latest message within the
# threshold (default 2000 ms) with no socket error; 1 = fail; other = harness error.
#
#   bash scripts/stale-chat-bench/run.sh [bench.mjs options, e.g. --profile --modes idle,loaded]
set -uo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
OUT=${STALE_BENCH_OUT:-$ROOT/out}
WORK=${STALE_BENCH_WORK:-$HOME/stale-chat-bench-work}
mkdir -p "$OUT"

NODE_VERSION=v24.13.1
NODE_DIR="$HOME/node-$NODE_VERSION-linux-x64"
if [ "$(node --version 2>/dev/null)" != "$NODE_VERSION" ]; then
  if [ ! -x "$NODE_DIR/bin/node" ]; then
    curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz" | tar -xJ -C "$HOME" || exit 3
  fi
  export PATH="$NODE_DIR/bin:$PATH"
fi
if [ "$(pnpm --version 2>/dev/null)" != "11.10.0" ]; then
  npm i -g pnpm@11.10.0 >"$OUT/pnpm-install.log" 2>&1 || { tail -40 "$OUT/pnpm-install.log"; exit 3; }
fi
echo "node $(node --version) pnpm $(pnpm --version) cpus $(nproc) mem $(free -g | awk '/Mem:/{print $2}')G disk $(df -h "$HOME" | awk 'NR==2{print $4}') free"
if [ ! -d node_modules/.pnpm ]; then
  pnpm install --frozen-lockfile >"$OUT/install.log" 2>&1 || { tail -60 "$OUT/install.log"; exit 3; }
fi

if [ ! -f apps/server/dist/bin.mjs ] || [ -n "${STALE_BENCH_REBUILD:-}" ]; then
  pnpm --filter t3 run build:bundle >"$OUT/build.log" 2>&1 || { tail -60 "$OUT/build.log"; exit 3; }
fi

node scripts/stale-chat-bench/bench.mjs --work "$WORK" --out "$OUT/results.json" "$@" 2>&1 | tee "$OUT/bench.log"
code=${PIPESTATUS[0]}

# Synthetic-only diagnostics.
for f in "$WORK"/data/server-*.log; do [ -f "$f" ] && tail -c 400000 "$f" >"$OUT/$(basename "$f")"; done
for f in "$WORK"/loop-*.ndjson; do [ -f "$f" ] && gzip -c "$f" >"$OUT/$(basename "$f").gz"; done
[ -f "$WORK/prepared.json" ] && cp "$WORK/prepared.json" "$OUT/"
exit "$code"
