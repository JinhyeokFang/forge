#!/bin/bash
# 검사 → 패키징 → 떠 있는 Forge 끄기 → /Applications 로 바꿔 끼우고 켜기
set -euo pipefail
cd "$(dirname "$0")/.."

npm run check --silent
npm run pack

APP_SRC="dist/Forge-darwin-arm64/Forge.app"
APP_DST="/Applications/Forge.app"
[ -d "$APP_SRC" ] || { echo "패키징 결과가 없어요: $APP_SRC"; exit 1; }

# 떠 있는 앱은 경로로 찾아 끈다 (SIGTERM 을 받으면 main.js 가 app.quit() 로 정상 종료한다)
quit_app() { # $1=앱 경로 $2=앱 이름
  local bin="$1/Contents/MacOS/$2"
  pgrep -f "$bin" >/dev/null || return 0
  pkill -TERM -f "$bin" 2>/dev/null || true
  for _ in $(seq 1 30); do
    pgrep -f "$bin" >/dev/null || return 0
    sleep 1
  done
  pkill -f "$bin" 2>/dev/null || true
}
quit_app "$APP_DST" Forge

rm -rf "$APP_DST"
cp -R "$APP_SRC" "$APP_DST"
# 핫 리로드용 코드와 뼈대 지문도 맞춰 둔다
DATA="${FORGE_DATA_DIR:-$HOME/.forge}"
mkdir -p "$DATA"
rm -rf "$DATA/live"; mkdir -p "$DATA/live"
cp -R renderer "$DATA/live/renderer"
cp sessions.js usage.js limits.js runner.js teams.js cli.js "$DATA/live/"
cat main.js preload.js package.json | shasum -a 256 | cut -c1-16 > "$DATA/bundle-hash"
echo "install-$(date +%H%M%S)" > "$DATA/live-version.pending"
xattr -dr com.apple.quarantine "$APP_DST" 2>/dev/null || true
mv "$DATA/live-version.pending" "$DATA/live-version"
open "$APP_DST"
echo "설치 완료: $APP_DST"
