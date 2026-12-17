#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
if [ ! -d node_modules ]; then bash scripts/npm.sh ci --no-fund --no-audit; fi
tools="$HOME/.local/share/rigcliweb/tools"
if [ -z "${RIG_BIN:-}" ] && [ ! -x "$tools/node_modules/.bin/rig" ]; then
  case "$(command -v rig || true)" in
    /mnt/*|'') bash scripts/npm.sh install --prefix "$tools" --no-audit --no-fund @openrig/cli@0.7.32 ;;
  esac
fi
if [ ! -f dist/server.mjs ] || [ ! -f dist/public/index.html ] || [ -n "$(find server shared web package.json package-lock.json vite.config.ts -newer dist/server.mjs -print -quit)" ]; then
  bash scripts/npm.sh run build
fi
exec node dist/server.mjs
