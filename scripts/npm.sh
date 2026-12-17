#!/bin/bash
set -eu
npm_path=$(command -v npm || true)
case "$npm_path" in
  /mnt/*) exec node "$(dirname "$npm_path")/node_modules/npm/bin/npm-cli.js" "$@" ;;
  '') exec corepack npm "$@" ;;
  *) exec npm "$@" ;;
esac