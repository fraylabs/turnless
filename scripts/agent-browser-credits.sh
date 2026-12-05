#!/usr/bin/env bash
# Boat job: the agent browser's credits, generated with Chromium's own
# tools/licenses/licenses.py from Google's official release source tarball for
# the pinned build. The same tarball is the source copy we keep. Re-run on every
# Chromium bump:
#   remote.run product=<your slot> dir=<abs repo> run="bash scripts/agent-browser-credits.sh" get=["out"] size=large timeoutMinutes=180
# Only public downloads; no secrets.
set -uo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
out="$repo/out"
work="$HOME/agent-browser-credits"
rm -rf "$work" "$out"
mkdir -p "$work" "$out"
trap 'rm -rf "$work"' EXIT
stamp() { echo "$(date -u +%H:%M:%S) $*"; }
df -h "$HOME" | tail -1

read -r url sha version <<<"$(python3 -I -c 'import json,sys;m=json.load(open(sys.argv[1]));s=m["sourceArchive"];print(s["url"],s["sha256"],m["version"])' "$repo/apps/desktop/agent-browser.json")"
tarball="$out/chromium-$version.tar.xz"
stamp "downloading"
curl -fsSL "$url" -o "$tarball" || exit 1
echo "$sha  $tarball" | sha256sum -c - || exit 1
echo "$sha  chromium-$version.tar.xz" >"$tarball.sha256"

# The whole tree: licenses.py skips a library whose license file is missing, so a
# partial unpack could silently drop credits. Progress and errors go to the job log.
stamp "unpacking"
tar -xJf "$tarball" -C "$work" --checkpoint=100000 --checkpoint-action=echo="%u records" || exit 1
src="$work/chromium-$version"
stamp "unpacked: $(du -sh "$src" | cut -f1)"
if ! timeout 5400 python3 "$src/tools/licenses/licenses.py" credits "$work/credits.html" >"$out/licenses.log" 2>&1; then
  stamp "licenses.py failed"
  tail -40 "$out/licenses.log"
  exit 1
fi
stamp "credits generated; licenses.log has $(wc -l <"$out/licenses.log") lines"
tail -20 "$out/licenses.log"
cp "$work/credits.html" "$out/agent-browser-credits.html"
echo "credits: $(wc -c <"$out/agent-browser-credits.html") bytes, $(grep -c 'class="product"' "$out/agent-browser-credits.html") products"
