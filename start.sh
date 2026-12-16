#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

for prog in node ffmpeg; do
  if ! command -v "$prog" >/dev/null 2>&1; then
    echo "Error: $prog is required." >&2
    exit 1
  fi
done

if curl -fsS http://127.0.0.1:4210/api/info >/dev/null 2>&1; then
  if command -v open >/dev/null 2>&1; then open "http://127.0.0.1:4210/"
  elif command -v termux-open-url >/dev/null 2>&1; then termux-open-url "http://127.0.0.1:4210/"
  elif command -v xdg-open >/dev/null 2>&1; then xdg-open "http://127.0.0.1:4210/"
  fi
  exit 0
fi

node tools/prepare-media.mjs
exec node server.mjs --open "$@"
