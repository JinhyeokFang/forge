// node-pty 미리 빌드된 spawn-helper 에 실행 권한이 빠져 오는 일이 있어 채운다 (없으면 posix_spawnp failed)
const fs = require('fs');
const path = require('path');
const base = path.join(__dirname, '..', 'node_modules', 'node-pty');
for (const dir of ['prebuilds/darwin-arm64', 'prebuilds/darwin-x64', 'build/Release']) {
  const p = path.join(base, dir, 'spawn-helper');
  try { if (fs.existsSync(p)) fs.chmodSync(p, 0o755); } catch { /* */ }
}
