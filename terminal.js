// 앱 안 내장 터미널 — node-pty 로 claude 를 띄우고 화면(xterm.js)과 IPC 로 잇는다.
// 바깥 터미널 앱은 쓰지 않는다. 띄울 명령은 runner.terminalSpec() 이 정해서, 화면은 종류만 고른다.
const pty = require('node-pty');

const terms = new Map(); // key → { p, spec, wc }

function open(wc, key, cmd, spec, { cols = 100, rows = 30 } = {}) {
  close(key);
  let p;
  try {
    p = pty.spawn(cmd.file, cmd.args, { name: 'xterm-256color', cols, rows, cwd: cmd.cwd, env: cmd.env });
  } catch (e) {
    return { ok: false, message: `터미널을 띄우지 못했어요: ${e.message}` };
  }
  const t = { p, spec, wc };
  terms.set(key, t);
  p.onData((d) => { if (!wc.isDestroyed()) wc.send('term:data', key, d); });
  p.onExit(({ exitCode }) => {
    if (terms.get(key) === t) terms.delete(key);
    if (!wc.isDestroyed()) wc.send('term:exit', key, exitCode);
    if (t.onExit) t.onExit(exitCode);
  });
  return { ok: true, key };
}

function write(key, data) {
  const t = terms.get(key);
  if (!t) return false;
  t.p.write(String(data));
  return true;
}

function resize(key, cols, rows) {
  const t = terms.get(key);
  if (t && cols > 0 && rows > 0) try { t.p.resize(Math.floor(cols), Math.floor(rows)); } catch { /* 이미 끝남 */ }
}

/** 닫기 — attach 는 SIGTERM 으로 떼기만 하고 백그라운드 세션은 계속 돈다 */
function close(key) {
  const t = terms.get(key);
  if (!t) return;
  terms.delete(key);
  try { t.p.kill('SIGTERM'); } catch { /* */ }
}

function closeAll() {
  for (const k of [...terms.keys()]) close(k);
}

/** 이 짧은 ID 에 붙어 있는 터미널이 있으면 그리로 글을 넣는 함수를 준다 */
function attachedWriter(shortId) {
  for (const [key, t] of terms) {
    if (t.spec.kind === 'attach' && t.spec.shortId === shortId) return (data) => write(key, data);
  }
  return null;
}

function onExit(key, fn) {
  const t = terms.get(key);
  if (t) t.onExit = fn;
}

module.exports = { open, write, resize, close, closeAll, attachedWriter, onExit };
