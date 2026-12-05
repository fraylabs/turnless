#!/usr/bin/env bash
set -euo pipefail
[ "$(uname -s)" = Linux ] || exit 1
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'kill "${display_pid:-0}" 2>/dev/null || true; rm -rf "$work"' EXIT
CI=true pnpm install --frozen-lockfile > "$work/install.log" 2>&1 || { tail -80 "$work/install.log"; exit 1; }
[ -e node_modules/effect ] || ln -s ../apps/server/node_modules/effect node_modules/effect
read -r url sha <<<"$(node -e 'const m=require(process.argv[1]).platforms["linux-x64"];console.log(m.url,m.sha256)' "$repo/apps/desktop/agent-browser.json")"
curl -fsSL "$url" -o "$work/base.zip"
echo "$sha  $work/base.zip" | sha256sum -c -
unzip -q "$work/base.zip" -d "$work"
cp "$work/chrome-linux/chrome_sandbox" "$work/chrome-linux/chrome-sandbox"
sudo -n chown root:root "$work/chrome-linux/chrome-sandbox"
sudo -n chmod 4755 "$work/chrome-linux/chrome-sandbox"
Xvfb :98 -screen 0 1440x900x24 -nolisten tcp >/dev/null 2>&1 & display_pid=$!
export DISPLAY=:98
mkdir -p "$work/media"
ffmpeg -loglevel error -f lavfi -i testsrc2=size=320x240:rate=24 -f lavfi -i sine=frequency=440 -t 2 -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart "$work/media/fixture.mp4"
ffmpeg -loglevel error -f lavfi -i testsrc2=size=320x240:rate=24 -f lavfi -i sine=frequency=440 -t 2 -c:v libvpx-vp9 -c:a libopus "$work/media/fixture.webm"
ISSUE17_FIRST_USE=1 ISSUE17_VIDEO=fixture.mp4 timeout 180 node apps/server/scripts/check-issue17-codec.mjs "$work/head-mp4" "$work/chrome-linux/chrome" "$work/media"
ISSUE17_FIRST_USE=1 ISSUE17_VIDEO=fixture.webm timeout 180 node apps/server/scripts/check-issue17-codec.mjs "$work/head-webm" "$work/chrome-linux/chrome" "$work/media"
if ISSUE17_VIDEO=fixture.mp4 timeout 180 node apps/server/scripts/check-issue17-codec.mjs "$work/base-mp4" "$work/chrome-linux/chrome" "$work/media" > "$work/base.log" 2>&1; then echo BASE_UNEXPECTED_PASS; exit 1; else cat "$work/base.log"; grep -q '"result":"success".*"decode":"error-4"' "$work/base.log"; echo BASE_EXPECTED_FAILURE; fi
ISSUE17_VIDEO=fixture.webm timeout 180 node apps/server/scripts/check-issue17-codec.mjs "$work/base-webm" "$work/chrome-linux/chrome" "$work/media"
# Check that a same-version browser switch retains an ordinary site profile.
ISSUE17_PORT=18963 ISSUE17_PROFILE_EXPECT=fresh-none ISSUE17_VIDEO=fixture.webm timeout 180 node apps/server/scripts/check-issue17-codec.mjs "$work/migration" "$work/chrome-linux/chrome" "$work/media"
ISSUE17_PORT=18963 ISSUE17_PROFILE_EXPECT=persisted-cookie ISSUE17_FIRST_USE=1 ISSUE17_VIDEO=fixture.webm timeout 180 node apps/server/scripts/check-issue17-codec.mjs "$work/migration" "$work/chrome-linux/chrome" "$work/media"
