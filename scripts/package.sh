#!/usr/bin/env bash
# Build the zip to upload to the Chrome Web Store.
# Whitelists only the files the extension (per manifest.json) actually needs,
# so .env, bench/, README.md etc. can never end up in the upload.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=$(node -pe "require('./manifest.json').version")
OUT="dist/shelf-$VERSION.zip"

rm -rf dist
mkdir -p dist
rm -f "$OUT"

zip -r "$OUT" \
  manifest.json \
  bg/ \
  board/ \
  content/ \
  icons/ \
  popup/ \
  -x '*.DS_Store'

echo "Wrote $OUT"
unzip -l "$OUT"
