#!/usr/bin/env bash
set -euo pipefail
task_probe_dir=$(mktemp -d)
task_xvfb_pid=""
task_wm_pid=""
cleanup() {
  if [ -n "$task_wm_pid" ]; then kill "$task_wm_pid" 2>/dev/null || true; fi
  if [ -n "$task_xvfb_pid" ]; then kill "$task_xvfb_pid" 2>/dev/null || true; fi
  rm -rf "$task_probe_dir"
}
trap cleanup EXIT
task_sudo=""
if [ "$(id -u)" != 0 ]; then sudo -n true; task_sudo="sudo -n"; fi
$task_sudo apt-get update -qq
for task_pkg in xvfb openbox xdotool xterm wmctrl x11-utils imagemagick unzip libnss3 libxss1 libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libdrm2 libxshmfence1 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libasound2t64 libgtk-3-0t64 libatk1.0-0 libatk-bridge2.0-0 libcups2 libasound2 libgtk-3-0; do
  DEBIAN_FRONTEND=noninteractive $task_sudo apt-get install -y -qq --no-install-recommends "$task_pkg" >/dev/null 2>&1 || true
done
if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 24 && minor >= 13 ? 0 : 1)' 2>/dev/null; then
  curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt -o "$task_probe_dir/node-sums.txt"
  task_node_tar=$(awk '$2 ~ /^node-v24.*-linux-x64\.tar\.xz$/ {print $2; exit}' "$task_probe_dir/node-sums.txt")
  curl -fsSL "https://nodejs.org/dist/latest-v24.x/$task_node_tar" -o "$task_probe_dir/$task_node_tar"
  (cd "$task_probe_dir" && grep " $task_node_tar\$" node-sums.txt | sha256sum -c -)
  tar -xJf "$task_probe_dir/$task_node_tar" -C "$task_probe_dir"
  export PATH="$task_probe_dir/${task_node_tar%.tar.xz}/bin:$PATH"
fi
corepack enable
pnpm install --frozen-lockfile > "$task_probe_dir/install.log" 2>&1 || { tail -50 "$task_probe_dir/install.log"; exit 1; }
read -r task_url task_sha < <(node -e 'const m=require(process.argv[1]).platforms["linux-x64"]; console.log(m.url,m.sha256)' "$PWD/apps/desktop/agent-browser.json")
curl -fsSL "$task_url" -o "$task_probe_dir/chrome.zip"
echo "$task_sha  $task_probe_dir/chrome.zip" | sha256sum -c -
unzip -q "$task_probe_dir/chrome.zip" -d "$task_probe_dir"
if [ "$(id -u)" != 0 ]; then
  cp "$task_probe_dir/chrome-linux/chrome_sandbox" "$task_probe_dir/chrome-linux/chrome-sandbox"
  $task_sudo chown root:root "$task_probe_dir/chrome-linux/chrome-sandbox"
  $task_sudo chmod 4755 "$task_probe_dir/chrome-linux/chrome-sandbox"
fi
ldd "$task_probe_dir/chrome-linux/chrome" | grep 'not found' && exit 1
Xvfb :98 -screen 0 1440x900x24 -nolisten tcp > "$task_probe_dir/xvfb.log" 2>&1 &
task_xvfb_pid=$!
export DISPLAY=:98
for task_try in {1..100}; do xdpyinfo -display :98 >/dev/null 2>&1 && break; sleep 0.1; done
xdpyinfo -display :98 >/dev/null
openbox > "$task_probe_dir/wm.log" 2>&1 &
task_wm_pid=$!
for task_try in {1..100}; do xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id' && break; sleep 0.1; done
xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id'
"$task_probe_dir/chrome-linux/chrome" --version
printf '#!/bin/bash\nexec "%s" --keep-alive-for-test "$@" 2>>"%s"\n' "$task_probe_dir/chrome-linux/chrome" "$task_probe_dir/chrome.log" > "$task_probe_dir/chrome-wrapper"
chmod +x "$task_probe_dir/chrome-wrapper"
export BOAT_CHROME="$task_probe_dir/chrome-wrapper"
timeout -k 5 150 node apps/server/scripts/agent-browser-capture-check.ts || { cat "$task_probe_dir/chrome.log"; exit 1; }
(cd apps/server && timeout 180 npx vp test run src/agentBrowser/agentBrowser.test.ts src/agentBrowser/seatTools.test.ts src/mcp/toolkits/board/agentBrowserHandlers.test.ts)
