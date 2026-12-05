#!/usr/bin/env bash
# Boat job: agent-desktop's crate credits, generated with cargo-about from the
# pinned tag's source for aarch64-apple-darwin. Re-run on every agent-desktop bump
# and commit out/agent-desktop-credits.html as apps/desktop/agent-desktop-credits.html:
#   remote.run product=<your slot> dir=<abs repo> run="bash scripts/agent-desktop-credits.sh" get=["out"] size=large timeoutMinutes=60
# Only public downloads; no secrets.
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
out="$repo/out"
work="$HOME/agent-desktop-credits"
rm -rf "$work" "$out"
mkdir -p "$out"
trap 'rm -rf "$work"' EXIT

read -r source version commit <<<"$(python3 -I -c 'import json,sys;m=json.load(open(sys.argv[1]));print(m["source"],m["version"],m["commit"])' "$repo/apps/desktop/agent-desktop.json")"
if ! command -v cargo >/dev/null 2>&1; then curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal >/dev/null; fi
. "$HOME/.cargo/env" 2>/dev/null || true
export PATH="$HOME/.cargo/bin:$PATH"
command -v cargo-about >/dev/null 2>&1 || cargo install cargo-about --locked --version 0.7.1 >/dev/null

git clone -q "$source" "$work"
git -C "$work" checkout -q "$commit"
cat >"$work/about.toml" <<'TOML'
accepted = ["Apache-2.0", "Apache-2.0 WITH LLVM-exception", "MIT", "MPL-2.0", "Unicode-3.0", "Unlicense", "BSD-3-Clause", "BSD-2-Clause", "ISC", "Zlib"]
targets = ["aarch64-apple-darwin"]
TOML
cat >"$work/about.hbs" <<HBS
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>agent-desktop v$version credits</title></head>
<body>
<h1>agent-desktop v$version (commit $commit): third-party Rust crates</h1>
<p>Generated with cargo-about for aarch64-apple-darwin from the tagged source.</p>
<ul>{{#each overview}}<li>{{name}} ({{count}})</li>{{/each}}</ul>
{{#each licenses}}
<h2>{{name}}</h2>
<p>Used by:</p>
<ul>{{#each used_by}}<li>{{crate.name}} {{crate.version}}</li>{{/each}}</ul>
<pre>{{text}}</pre>
{{/each}}
</body></html>
HBS
(cd "$work" && cargo about generate --manifest-path src/Cargo.toml --locked about.hbs -o "$out/agent-desktop-credits.html")

# cargo-about only sees the crate graph; the Rust standard library (and the crates
# it vendors) is linked into the binary too. Read the rustc commit from the
# release binary itself and append std's crate list and licence files at it.
read -r url sha256 <<<"$(python3 -I -c 'import json,sys;p=json.load(open(sys.argv[1]))["platforms"]["mac-arm64"];print(p["url"],p["sha256"])' "$repo/apps/desktop/agent-desktop.json")"
curl -sSfL "$url" -o "$work/release.tar.gz"
echo "$sha256  $work/release.tar.gz" | sha256sum -c --quiet
mkdir -p "$work/release" && tar -xzf "$work/release.tar.gz" -C "$work/release"
rustc_commit="$(python3 -I -c 'import pathlib,re,sys
for f in sorted(pathlib.Path(sys.argv[1]).rglob("*")):
    m = f.is_file() and re.search(rb"/rustc/([0-9a-f]{40})/", f.read_bytes())
    if m: print(m.group(1).decode()); break' "$work/release")"
[ -n "$rustc_commit" ] || { echo "no rustc commit in the release binary" >&2; exit 1; }
for f in library/Cargo.lock COPYRIGHT LICENSE-MIT LICENSE-APACHE; do
  curl -sSfL "https://raw.githubusercontent.com/rust-lang/rust/$rustc_commit/$f" -o "$work/std-$(basename "$f")"
done
python3 -I - "$out/agent-desktop-credits.html" "$work" "$rustc_commit" <<'PY'
import html, re, sys
out, work, commit = sys.argv[1:]
lock = open(f"{work}/std-Cargo.lock").read()
crates = sorted(
    {(m[0], m[1]) for m in re.findall(r'\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"\nsource = "registry', lock)}
)
part = [
    "<h1>Rust standard library</h1>",
    f"<p>Linked statically from the Rust toolchain at rust-lang/rust commit {commit}, read from the release binary. "
    "The standard library (std, core and alloc) is covered by the Rust project's COPYRIGHT and licence files below. "
    "Listed below are the crates.io packages in the standard library's Cargo.lock at that commit, for all targets; this build links a subset of them, each under the licence it publishes on crates.io.</p>",
    "<ul>" + "".join(f"<li>{html.escape(n)} {html.escape(v)}</li>" for n, v in crates) + "</ul>",
]
for name in ("COPYRIGHT", "LICENSE-MIT", "LICENSE-APACHE"):
    part.append(f"<h2>{name}</h2>\n<pre>{html.escape(open(f'{work}/std-{name}').read())}</pre>")
page = open(out).read()
assert page.rstrip().endswith("</body></html>")
open(out, "w").write(page.rstrip()[: -len("</body></html>")] + "\n".join(part) + "\n</body></html>\n")
PY
echo "credits: $(wc -c <"$out/agent-desktop-credits.html") bytes for agent-desktop v$version ($commit)"
