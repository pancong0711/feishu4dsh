#!/usr/bin/env bash
# Build and pack one sanitized feishu4dsh connector release.
#
# Usage: bash scripts/pack-connector-release.sh [output-dir]
# Default output: ./release-artifacts/<version>
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VERSION="$(node -p "require('./package.json').version")"
OUT="${1:-$PWD/release-artifacts/$VERSION}"
mkdir -p "$OUT"

# The package entrypoints are lib/*.js. Always rebuild from source before pack.
node -e "const fs=require('node:fs');for(const p of ['lib','tsconfig.tsbuildinfo'])fs.rmSync(p,{recursive:true,force:true})"
./node_modules/.bin/tsc -b --pretty false

if [ ! -f lib/gateway/main.js ] || [ ! -f lib/index.js ]; then
  echo "✗ build output missing lib/index.js or lib/gateway/main.js" >&2
  exit 1
fi

npm_config_cache="${NPM_CONFIG_CACHE:-$OUT/.npm-cache}" \
  npm pack --pack-destination "$OUT"

TARBALL="$OUT/feishu4dsh-$VERSION.tgz"
[ -f "$TARBALL" ] || { echo "✗ tarball missing: $TARBALL" >&2; exit 1; }

# Release checksum files must contain only the artifact basename, never a
# host/temporary absolute path.
(
  cd "$OUT"
  sha256sum "feishu4dsh-$VERSION.tgz" > "SHA256SUMS-feishu4dsh-$VERSION.txt"
  cp "$ROOT/compatibility.json" "compatibility-$VERSION.json"
)

echo "✅ release artifacts ready: $OUT"
cat "$OUT/SHA256SUMS-feishu4dsh-$VERSION.txt"
