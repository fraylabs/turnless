#!/usr/bin/env bash
# Run on Boat: use a disposable copy of the pinned SDK's Linux CLI and no real credentials.
set -euo pipefail
repo_dir="$(cd "$(dirname "$0")/.." && pwd)"
cli_dir="$(mktemp -d)"
trap 'rm -rf "$cli_dir"' EXIT
case "$(uname -m)" in
  x86_64) cli_arch=x64 ;;
  aarch64|arm64) cli_arch=arm64 ;;
  *) echo "Unsupported Boat architecture: $(uname -m)" >&2; exit 1 ;;
esac
sdk_version="$(cd "$repo_dir/apps/server" && node -p 'JSON.parse(require("fs").readFileSync(require("path").join(require("path").dirname(require.resolve("@anthropic-ai/claude-agent-sdk")), "package.json"), "utf8")).version')"
cli_package="@anthropic-ai/claude-agent-sdk-linux-$cli_arch"
npm install --prefix "$cli_dir" --no-audit --no-fund "$cli_package@$sdk_version"
QA_CLAUDE_BIN="$(find "$cli_dir/node_modules/$cli_package" -type f -name claude -print -quit)"
if [ -z "$QA_CLAUDE_BIN" ]; then
  echo 'The matching Claude CLI binary is missing.' >&2
  exit 1
fi
export QA_CLAUDE_BIN
cd "$repo_dir/apps/server"
pnpm exec vp test run src/mcp/toolkits/board/claude-inventory.test.ts --testTimeout 60000
