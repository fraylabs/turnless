#!/bin/bash
# Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
# One isolated RC launch; same clean-install lifecycle, explicit evidence/cleanup.
set -eu
exec node "$(dirname "$0")/rc-clean-home.mjs" "$@"
