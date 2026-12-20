#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
if [ ! -d node_modules ]; then bash scripts/npm.sh ci --no-fund --no-audit; fi
node_modules/.bin/tsx scripts/ensure-openrig.ts
if [ ! -f dist/server.mjs ] || [ ! -f dist/public/index.html ] || [ -n "$(find server shared web package.json package-lock.json vite.config.ts -newer dist/server.mjs -print -quit)" ]; then
  bash scripts/npm.sh run build
fi
exec node dist/server.mjs
