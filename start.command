#!/bin/zsh -l
set -eu
cd -- "$(dirname -- "$0")"
exec bash ./start.sh "$@"
