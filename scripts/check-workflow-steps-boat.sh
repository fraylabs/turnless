#!/usr/bin/env bash
# Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
# Boat walk of the workflow steps: the real server and Vite renderer, a throwaway company,
# a stand-in GitHub on this machine's own loopback. Run against an app revision:
#   remote.run product=<your slot> dir=<abs repo> run="bash scripts/check-workflow-steps-boat.sh" get=["out"] size=large
# Another source commit: make a worktree of it, bring these files over and run it there:
#   git worktree add ../walk-<commit> <commit>
#   git -C ../walk-<commit> checkout <branch with this script> -- scripts/check-workflow-steps-boat.sh scripts/workflow-steps-walk
# Set WALK_SOURCE=<commit> to record the app revision in the walk results.
# Passing "broken" also runs a scratch server with one hold removed and expects the walk to catch it.
# Linux only, made-up names and tokens only, no model. api.github.com is mapped to 127.0.0.1 while
# the job runs, so the app reaches nothing outside.
set -uo pipefail
[ "$(uname -s)" = Linux ] || { echo "Boat only"; exit 1; }
export CI=true NO_COLOR=1
repo="$(cd "$(dirname "$0")/.." && pwd)"
out="$repo/out"
# Outside the repository and any hidden folder; the app refuses redirected storage.
work="$HOME/workflow-steps-walk"
sudo_cmd="sudo -n"; [ "$(id -u)" = 0 ] && sudo_cmd=""
if [ -d "$work" ]; then rm -r -- "$work"; fi
if [ -d "$out" ]; then rm -r -- "$out"; fi
mkdir -p "$work" "$out"
work="$(realpath "$work")"
cleanup() {
  pkill -f "$work" 2>/dev/null
  if [ -n "${vite_pid:-}" ]; then kill -- "-$vite_pid" 2>/dev/null; fi
  if [ -n "${xvfb_pid:-}" ]; then kill "$xvfb_pid" 2>/dev/null; fi
  $sudo_cmd sed -i '/# workflow-steps-walk$/d' /etc/hosts
  if [ -d "$work" ]; then rm -r -- "$work"; fi
}
trap cleanup EXIT

run() { # name, command...: quiet unless it fails
  local name=$1; shift
  if ! ("$@") > "$out/$name.log" 2>&1; then echo "$name failed"; tail -60 "$out/$name.log"; exit 1; fi
}

$sudo_cmd apt-get update -qq >/dev/null 2>&1
for pkg in xvfb unzip openssl libsecret-1-dev fonts-liberation libnss3 libxss1 libxkbcommon0 libxcomposite1 \
  libxdamage1 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libdrm2 libxshmfence1 libatk1.0-0t64 \
  libatk-bridge2.0-0t64 libcups2t64 libasound2t64 libgtk-3-0t64; do
  DEBIAN_FRONTEND=noninteractive $sudo_cmd apt-get install -y -qq --no-install-recommends "$pkg" >/dev/null 2>&1 || true
done
if [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 24 ]; then
  curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt -o "$work/node-sums.txt" || exit 1
  tarball="$(grep -o 'node-v24[^ ]*-linux-x64.tar.xz' "$work/node-sums.txt" | head -1)"
  curl -fsSL "https://nodejs.org/dist/latest-v24.x/$tarball" -o "$work/$tarball" || exit 1
  (cd "$work" && grep " $tarball\$" node-sums.txt | sha256sum -c -) || exit 1
  tar -xJf "$work/$tarball" -C "$work"
  export PATH="$work/${tarball%.tar.xz}/bin:$PATH"
fi
echo "node $(node --version)"

cd "$repo"
corepack enable 2>/dev/null || $sudo_cmd env "PATH=$PATH" corepack enable
run install pnpm install --frozen-lockfile
run turnless-install bash -c 'cd turnless && npm install --no-audit --no-fund'
run loader npm install --prefix "$work/loader" --no-audit --no-fund tsx@4.21.0
export WALK_TSX="$work/loader/node_modules/tsx/dist/loader.mjs"
# Vite serves the app and proxies its API and WebSocket to the disposable server.
export WALK_RENDERER=http://127.0.0.1:13916
HOST=127.0.0.1 PORT=13916 T3CODE_PORT=13915 T3CODE_SINGLE_ORIGIN_DEV=1 \
  TURNLESS_BUILD=1 TURNLESS_BRAND=public setsid pnpm --filter @t3tools/web dev \
  > "$out/renderer.log" 2>&1 & vite_pid=$!
if ! timeout -k 5 180 bash -c 'until curl -fsS "$WALK_RENDERER" -o /dev/null; do sleep 1; done' 2>"$out/renderer-ready.log"; then
  tail -60 "$out/renderer.log"
  exit 1
fi

read -r url sha <<<"$(node -e 'const m=require(process.argv[1]).platforms["linux-x64"];console.log(m.url,m.sha256)' "$repo/apps/desktop/agent-browser.json")"
curl -fsSL "$url" -o "$work/chrome.zip" || exit 1
echo "$sha  $work/chrome.zip" | sha256sum -c - || exit 1
unzip -q "$work/chrome.zip" -d "$work"; rm "$work/chrome.zip"
cp "$work/chrome-linux/chrome_sandbox" "$work/chrome-linux/chrome-sandbox"
$sudo_cmd chown root:root "$work/chrome-linux/chrome-sandbox"
$sudo_cmd chmod 4755 "$work/chrome-linux/chrome-sandbox"
Xvfb :97 -screen 0 1600x1200x24 -nolisten tcp >/dev/null 2>&1 & xvfb_pid=$!
export DISPLAY=:97

# The stand-in GitHub: api.github.com is this machine, with a certificate from a throwaway CA.
tls="$work/tls"; mkdir -p "$tls"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=Workflow walk throwaway CA" -keyout "$tls/ca.key" -out "$tls/ca.crt" >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj "/CN=api.github.com" -keyout "$tls/api.key" -out "$tls/api.csr" >/dev/null 2>&1
printf 'subjectAltName=DNS:api.github.com\nextendedKeyUsage=serverAuth\n' > "$tls/ext.cnf"
openssl x509 -req -in "$tls/api.csr" -CA "$tls/ca.crt" -CAkey "$tls/ca.key" -CAcreateserial -days 2 -extfile "$tls/ext.cnf" -out "$tls/api.crt" >/dev/null 2>&1
test -s "$tls/api.crt" || { echo "no certificate"; exit 1; }
echo "127.0.0.1 api.github.com github.com # workflow-steps-walk" | $sudo_cmd tee -a /etc/hosts >/dev/null
$sudo_cmd sysctl -qw net.ipv4.ip_unprivileged_port_start=443 || { echo "port 443 is not available"; exit 1; }

walk() { # name, repo to run
  mkdir -p "$out/$1" "$work/$1"
  NODE_EXTRA_CA_CERTS="$tls/ca.crt" timeout -k 30 2400 node "$2/scripts/workflow-steps-walk/walk.mjs" "$work/$1" "$out/$1" "$tls" "$work/chrome-linux/chrome"
}
walk walk "$repo"; status=$?
echo "walk exit $status"

if [ "${1:-}" = broken ]; then
  # One hold broken on purpose: a step that waits on a person no longer holds work under the item.
  scratch="$work/scratch"
  mkdir "$scratch" && tar -C "$repo" --exclude=./out --exclude=./.git -cf - . | tar -C "$scratch" -xf -
  cd "$scratch"
  old='  if (state.phase === "working" \&\& !state.restricted) return null;'
  sed -i "s/^${old}\$/  return null;/" turnless/modules/coordination/workflow-steps.mjs
  if cmp -s turnless/modules/coordination/workflow-steps.mjs "$repo/turnless/modules/coordination/workflow-steps.mjs"; then echo "BREAK NOT APPLIED"; exit 1; fi
  diff "$repo/turnless/modules/coordination/workflow-steps.mjs" turnless/modules/coordination/workflow-steps.mjs | tee "$out/broken.diff"
  WALK_LIMIT_MINUTES=8 WALK_PARTS="0 1a 2a" walk broken "$scratch"; broken=$?
  echo "broken walk exit $broken"
  # Red with the hold broken and not red without it.
  red() { sed -n 's/^FAIL \([^ ]*\) .*/\1/p' "$out/$1/results.txt" | sort -u; }
  comm -13 <(red walk) <(red broken) | tee "$out/broken-only-red.txt"
  if [ "$broken" = 0 ] || ! grep -q '^2\.a2\.run\.' "$out/broken-only-red.txt" || ! grep -q '^2\.a2\.task\.' "$out/broken-only-red.txt"; then
    echo "BROKEN HOLD NOT CAUGHT"; exit 1
  fi
  echo "BROKEN HOLD CAUGHT: $(wc -l < "$out/broken-only-red.txt") checks red only with the hold broken"
fi
exit $status
