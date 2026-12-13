#!/bin/bash
# 설치된 Forge 에 바뀐 코드를 넣는다.
#  - 화면·세션·팀·실행 모듈만 바뀌었으면: ~/.forge/live 를 바꿔 끼우고 핫 리로드 (재시작 없음)
#  - main.js·preload.js·패키지가 바뀌었으면: 전체 재설치 (재시작)
set -euo pipefail
cd "$(dirname "$0")/.."
DATA="${FORGE_DATA_DIR:-$HOME/.forge}"
LIVE="$DATA/live"
STAMP="$DATA/bundle-hash"

npm run check --silent

bundle_hash() { cat main.js preload.js package.json | shasum -a 256 | cut -c1-16; }
NOW=$(bundle_hash)
if [ ! -d /Applications/Forge.app ] || [ "$(cat "$STAMP" 2>/dev/null)" != "$NOW" ]; then
  echo "앱 뼈대(main.js·preload.js·package.json)가 바뀌어 전체 재설치해요."
  bash scripts/install-app.sh
  exit 0
fi

TMP="$DATA/live.tmp.$$"
rm -rf "$TMP"; mkdir -p "$TMP"
cp -R renderer "$TMP/renderer"
cp sessions.js usage.js limits.js runner.js teams.js cli.js "$TMP/"
rm -rf "$DATA/live.old"
[ -d "$LIVE" ] && mv "$LIVE" "$DATA/live.old"
mv "$TMP" "$LIVE"
rm -rf "$DATA/live.old"
VER="$(git rev-parse --short HEAD 2>/dev/null || echo dev)$(git diff --quiet 2>/dev/null || echo '+')-$(date +%H%M%S)"
echo "$VER" > "$DATA/live-version"
echo "핫 리로드: $VER"
