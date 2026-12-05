#!/usr/bin/env bash
# Boat job for the agent browser checks. Re-run on every Chromium bump:
#   remote.run product=<your slot> dir=<abs repo> run="bash scripts/agent-browser-boat-check.sh" get=["out"]
# "... check.sh step2" runs the seat-tool checks instead: a probe page and a fake
# Stripe sign-in with fake values against a fake local vault.
# Linux only. Local pages only: Boat never loads a real site (Stripe, Cloudflare,
# Google or anywhere we hold an account) and never signs in. The browser pages are
# served in the job on made-up .test hostnames that /etc/hosts maps to 127.0.0.1,
# over https with a throwaway CA trusted only by the job's own NSS database.
set -uo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
out="$repo/out"
work="$HOME/agent-browser-check"
rm -rf "$work" "$out"
mkdir -p "$work" "$out"
cleanup() {
  pkill -f "$work" 2>/dev/null
  kill "${xvfb_pid:-0}" 2>/dev/null
  if [ -n "${hosts_cmd:-}" ]; then $hosts_cmd sed -i '/# turnless-boat-local$/d' /etc/hosts; fi
  rm -rf "$work"
}
trap cleanup EXIT

sudo_cmd=""
if [ "$(id -u)" != 0 ]; then
  if sudo -n true 2>/dev/null; then sudo_cmd="sudo -n"; fi
fi
echo "uid $(id -u), sudo: ${sudo_cmd:-none}, $(. /etc/os-release && echo "$PRETTY_NAME")"

if command -v apt-get >/dev/null && { [ "$(id -u)" = 0 ] || [ -n "$sudo_cmd" ]; }; then
  $sudo_cmd apt-get update -qq >/dev/null
  for pkg in xvfb xdotool imagemagick unzip python3 openssl libnss3-tools libcap2-bin fonts-liberation libnss3 libxss1 libxkbcommon0 \
    libxcomposite1 libxdamage1 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libdrm2 libxshmfence1 \
    libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libasound2t64 libgtk-3-0t64 \
    libatk1.0-0 libatk-bridge2.0-0 libcups2 libasound2 libgtk-3-0; do
    DEBIAN_FRONTEND=noninteractive $sudo_cmd apt-get install -y -qq --no-install-recommends "$pkg" >/dev/null 2>&1 || true
  done
fi

node_bin="node"
if [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 24 ]; then
  curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt -o "$work/node-sums.txt"
  tarball="$(grep -o 'node-v24[^ ]*-linux-x64.tar.xz' "$work/node-sums.txt" | head -1)"
  curl -fsSL "https://nodejs.org/dist/latest-v24.x/$tarball" -o "$work/$tarball"
  (cd "$work" && grep " $tarball\$" node-sums.txt | sha256sum -c -) || exit 1
  tar -xJf "$work/$tarball" -C "$work"
  node_bin="$work/${tarball%.tar.xz}/bin/node"
fi
echo "node $("$node_bin" --version)"

# The pinned build, checked against the manifest.
read -r url sha <<<"$("$node_bin" -e 'const m=require(process.argv[1]).platforms["linux-x64"];console.log(m.url,m.sha256)' "$repo/apps/desktop/agent-browser.json")"
curl -fsSL "$url" -o "$work/chrome-linux.zip" || exit 1
echo "$sha  $work/chrome-linux.zip" | sha256sum -c - || exit 1
unzip -q "$work/chrome-linux.zip" -d "$work"
chrome_dir="$work/chrome-linux"
"$chrome_dir/chrome" --version | tee "$out/version.txt"

# Without root, Chromium's sandbox needs its setuid helper.
if [ "$(id -u)" != 0 ] && [ -n "$sudo_cmd" ] && [ -f "$chrome_dir/chrome_sandbox" ]; then
  cp "$chrome_dir/chrome_sandbox" "$chrome_dir/chrome-sandbox"
  $sudo_cmd chown root:root "$chrome_dir/chrome-sandbox"
  $sudo_cmd chmod 4755 "$chrome_dir/chrome-sandbox"
fi
ldd "$chrome_dir/chrome" | grep 'not found' && echo "missing libraries above"

# Made-up hostnames on loopback, and a throwaway CA for them.
hosts="$("$node_bin" -e 'import(process.argv[1]).then((m) => console.log(m.LOCAL_HOSTS.join(" ")))' "$repo/apps/server/scripts/agent-browser-boat-local.ts")"
[ -n "$hosts" ] || { echo "no local hostnames"; exit 1; }
if [ "$(id -u)" = 0 ]; then hosts_cmd="env"; elif [ -n "$sudo_cmd" ]; then hosts_cmd="$sudo_cmd"; else
  echo "needs root or sudo to map the local hostnames"; exit 1
fi
echo "127.0.0.1 $hosts # turnless-boat-local" | $hosts_cmd tee -a /etc/hosts >/dev/null
tls="$work/tls"
mkdir -p "$tls"
san="$(for h in $hosts; do printf 'DNS:%s,' "$h"; done)"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=Turnless Boat throwaway CA" \
  -keyout "$tls/ca.key" -out "$tls/ca.pem" >/dev/null 2>&1 || exit 1
openssl req -newkey rsa:2048 -nodes -subj "/CN=boat-local" -keyout "$tls/leaf.key" -out "$tls/leaf.csr" >/dev/null 2>&1 || exit 1
printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "${san%,}" >"$tls/ext.cnf"
openssl x509 -req -in "$tls/leaf.csr" -CA "$tls/ca.pem" -CAkey "$tls/ca.key" -CAcreateserial \
  -days 2 -extfile "$tls/ext.cnf" -out "$tls/leaf.pem" >/dev/null 2>&1 || exit 1
# Chromium reads trust from $HOME/.pki/nssdb, so the browsers get a HOME inside the job.
export HOME="$work/home"
mkdir -p "$HOME/.pki/nssdb"
certutil -N -d "sql:$HOME/.pki/nssdb" --empty-password || exit 1
certutil -A -d "sql:$HOME/.pki/nssdb" -n boat-local-ca -t "C,," -i "$tls/ca.pem" || exit 1
export BOAT_LOCAL_CERT="$tls/leaf.pem" BOAT_LOCAL_KEY="$tls/leaf.key"

Xvfb :99 -screen 0 1440x900x24 -nolisten tcp >/dev/null 2>&1 &
xvfb_pid=$!
export DISPLAY=:99
sleep 2

pnpm install --frozen-lockfile > "$work/install.log" 2>&1 || { tail -60 "$work/install.log"; exit 1; }
[ -e node_modules/effect ] || ln -s ../apps/server/node_modules/effect node_modules/effect
cp apps/server/src/agentBrowser/extension/bg.js "$work/head-bg.js"
SLOW_EXPECTED=head timeout 120 "$node_bin" "$repo/apps/server/scripts/check-slow-session.mjs" "$chrome_dir" "$work" "$out" || exit 1
if [ -f scripts/issue29-base-bg.js ]; then cp scripts/issue29-base-bg.js apps/server/src/agentBrowser/extension/bg.js; else git show d4b66435:apps/server/src/agentBrowser/extension/bg.js > apps/server/src/agentBrowser/extension/bg.js; fi
SLOW_EXPECTED=base timeout 120 "$node_bin" "$repo/apps/server/scripts/check-slow-session.mjs" "$chrome_dir" "$work" "$out" || exit 1
cp "$work/head-bg.js" apps/server/src/agentBrowser/extension/bg.js
