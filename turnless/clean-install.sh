#!/bin/bash
# Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
# Run from a desktop-capable seat. Never launches against an existing profile.
set -eu

scratch=${1:?Usage: clean-install.sh ABSOLUTE_SCRATCH_FOLDER DEV_APP_BUNDLE [DEBUG_PORT] [LOGIN_FIXTURE_HOME] [missing-clis]}
bundle=${2:?Pass a freshly built scratch Dev .app as the second argument.}
debug_port=${3:-0}
login_fixture=${4:-}
cli_fixture=${5:-}
claude_config=${6:-}
profile_mode=${7:-}
case "$profile_mode" in ''|rc-empty) ;; *) echo 'Unknown profile mode.' >&2; exit 2 ;; esac
if [ "$profile_mode" = rc-empty ] && { [ -n "$login_fixture" ] || [ -n "$claude_config" ]; }; then
  echo 'RC empty profile refuses existing login folders.' >&2; exit 2
fi
case "$cli_fixture" in
  ''|missing-clis|stub-success|stub-failure|stub-cancel|stub-hang) ;;
  *) echo 'CLI fixture: missing-clis, stub-success, stub-failure, stub-cancel or stub-hang.' >&2; exit 2 ;;
esac
case "$cli_fixture" in stub-*)
  if [ -n "$login_fixture" ] || [ -n "$claude_config" ]; then echo 'Stub CLIs cannot use existing login folders.' >&2; exit 2; fi ;;
esac
case "$debug_port" in ''|*[!0-9]*) echo 'Debug port must be a number.' >&2; exit 2 ;; esac
if [ "$debug_port" -ne 0 ] && { [ "$debug_port" -lt 1024 ] || [ "$debug_port" -gt 65535 ]; }; then
  echo 'Debug port must be 0 (disabled), or between 1024 and 65535.' >&2
  exit 2
fi
debug_args=()
if [ "$debug_port" -ne 0 ]; then
  debug_args=("--remote-debugging-address=127.0.0.1" "--remote-debugging-port=$debug_port")
fi
case "$scratch" in /*) ;; *) echo 'Scratch folder must be absolute.' >&2; exit 2 ;; esac
case "$bundle" in /*) ;; *) echo 'App bundle must be absolute.' >&2; exit 2 ;; esac
binary="$bundle/Contents/MacOS/Turnless Dev"
if [ "$profile_mode" = rc-empty ]; then
  executable=$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$bundle/Contents/Info.plist")
  case "$executable" in ''|*/*|.|..) echo 'Invalid bundle executable.' >&2; exit 2 ;; esac
  binary="$bundle/Contents/MacOS/$executable"
fi
if [ ! -x "$binary" ]; then
  echo "Turnless Dev executable not found: $binary" >&2
  exit 2
fi
mkdir -p "$scratch"
run_dir=$(mktemp -d "$scratch/clean-install.XXXXXX")
mkdir -p "$run_dir/home" "$run_dir/tmp"
# Optional existing-login scenario: point the CLIs at the original folders.
# No credentials are read or copied by this harness. The CLIs manage their login.
login_args=()
if [ "$profile_mode" = rc-empty ]; then
  mkdir -p "$run_dir/data/home/.codex" "$run_dir/data/home/.claude"
  chmod 700 "$run_dir" "$run_dir/home" "$run_dir/data" "$run_dir/data/home" "$run_dir/data/home/.codex" "$run_dir/data/home/.claude"
  login_args+=("CODEX_HOME=$run_dir/data/home/.codex" "CLAUDE_CONFIG_DIR=$run_dir/data/home/.claude" "CLAUDE_SECURESTORAGE_CONFIG_DIR=$run_dir/data/home/.claude")
fi
if [ -n "$login_fixture" ]; then
  case "$login_fixture" in /*) ;; *) echo 'Login fixture HOME must be absolute.' >&2; exit 2 ;; esac
  if [ -d "$login_fixture/.codex" ]; then login_args+=("CODEX_HOME=$login_fixture/.codex"); fi
  if [ -d "$login_fixture/.claude" ]; then login_args+=("CLAUDE_CONFIG_DIR=$login_fixture/.claude"); fi
  printf 'existing login used in place (CLI-managed)\n' > "$run_dir/login-scenario.txt"
else
  printf 'empty HOME\n' > "$run_dir/login-scenario.txt"
fi
# Explicit existing Claude profile (e.g. a user-managed non-default CLI config).
if [ -n "$claude_config" ]; then
  case "$claude_config" in /*) ;; *) echo 'Claude config folder must be absolute.' >&2; exit 2 ;; esac
  if [ ! -d "$claude_config" ]; then echo 'Claude config folder does not exist.' >&2; exit 2; fi
  login_args+=("CLAUDE_CONFIG_DIR=$claude_config")
  printf 'existing Claude config used in place (CLI-managed)\n' >> "$run_dir/login-scenario.txt"
fi
# A separate missing-binary fixture ignores the Mac's installed CLIs and points
# each account at its future private install location. It never removes a CLI.
if [ -n "$cli_fixture" ]; then
  node -e 'const fs=require("node:fs"),p=require("node:path"),r=process.argv[1]; const dir=p.join(r,"data/t3/userdata"); fs.mkdirSync(dir,{recursive:true,mode:448}); fs.writeFileSync(p.join(dir,"settings.json"),JSON.stringify({providers:{codex:{binaryPath:p.join(r,"data/home/.local/bin/codex")},claudeAgent:{binaryPath:p.join(r,"data/home/.local/bin/claude")}}}),{mode:384});' "$run_dir"
  printf 'missing CLIs (private absolute paths)\n' > "$run_dir/cli-scenario.txt"
fi
case "$cli_fixture" in stub-*)
  node -e 'const fs=require("node:fs"),p=require("node:path"),r=process.argv[1],outcome=process.argv[2],source=process.argv[3]; const dir=p.join(r,"data/home/.local/bin"); fs.mkdirSync(dir,{recursive:true,mode:448}); for(const name of ["codex","claude"]) fs.writeFileSync(p.join(dir,name),"#!"+process.execPath+"\n"+fs.readFileSync(source,"utf8"),{mode:493}); fs.writeFileSync(p.join(dir,"scenario.json"),JSON.stringify({codex:outcome,claude:outcome}),{mode:384});' \
    "$run_dir" "${cli_fixture#stub-}" "$(dirname "$0")/fixtures/provider-setup-cli.mjs"
  printf '%s (protocol fixtures, no real provider)\n' "$cli_fixture" > "$run_dir/cli-scenario.txt" ;;
esac
# Use the workspace's <TURNLESS_WORKSPACE_DIR, default .turnless>/tmp ancestor even when scratch has deeper subfolders.
# The helper refuses a path too long for Mac sockets; it never falls back to /tmp.
run_tmp=$(node "$(dirname "$0")/clean-install-temp.mjs" "$scratch")
printf '%s\n' "$run_tmp" > "$run_dir/tmp-path.txt"
printf '%s\n' "$bundle" > "$run_dir/app-bundle.txt"
/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' \
  "$bundle/Contents/Info.plist" > "$run_dir/app-version.txt"
printf 'Isolated run: %s\n' "$run_dir"
printf 'Electron CDP port: %s (0 means disabled). Capture this app page with Playwright.\n' "$debug_port"
printf 'Quit this isolated Dev window to finish the log.\n'
# HOME is intentionally empty. Bootstrap subsequently uses data/home as HOME.
# On macOS the current bootstrap still links the OS account's keychain, so this
# tests fresh app state, not a new OS account with no provider credentials.
date -u +%Y-%m-%dT%H:%M:%SZ > "$run_dir/launch-time.txt"
set +e
env -i \
  HOME="$run_dir/home" \
  TMPDIR="$run_tmp/" \
  PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  LANG=en_US.UTF-8 \
  GIT_CEILING_DIRECTORIES="$run_dir/data" \
  TURNLESS_EXPERIMENT_ROOT="$run_dir/data" \
  ${login_args[@]+"${login_args[@]}"} \
  "$binary" ${debug_args[@]+"${debug_args[@]}"} > "$run_dir/launch.log" 2>&1
launch_status=$?
set -e
printf '%s\n' "$launch_status" > "$run_dir/exit-code.txt"
if [ "$launch_status" -ne 0 ]; then
  printf 'Dev exited with code %s. See %s/launch.log and macOS DiagnosticReports.\n' \
    "$launch_status" "$run_dir" >&2
fi
exit "$launch_status"
