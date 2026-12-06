#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export PORT="${PORT:-${LOCAL_PORT:-8787}}"
exec node server.js
