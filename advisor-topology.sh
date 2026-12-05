#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ADVISOR_SCRIPT="$SCRIPT_DIR/tools/topology_advisor.mjs"
if [ ! -f "$ADVISOR_SCRIPT" ]; then
  ADVISOR_SCRIPT="$SCRIPT_DIR/topology_advisor.mjs"
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node was not found in PATH. Please install Node.js 20+ first." >&2
  exit 1
fi

if [ ! -f "$ADVISOR_SCRIPT" ]; then
  echo "Error: cannot find tools/topology_advisor.mjs" >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  exec node "$ADVISOR_SCRIPT" --interactive
else
  exec node "$ADVISOR_SCRIPT" "$@"
fi
