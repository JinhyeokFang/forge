// claude CLI 로 세션을 움직인다 — Claude 데스크톱 앱이 꺼져 있어도 돈다.
//
//  - 새 작업        : claude --bg -n <이름> --permission-mode <모드> -- <지시>   (모드: 고른 것 > 설정의 전역 기본)
//  - 끝난 세션 이어가기 : claude --bg --resume <sessionId> --permission-mode <세션별 > 전역 기본> -- <지시>
//  - 떠 있는 백그라운드 세션: 숨긴 pty 에서 claude attach <id> → 붙여 넣고 Enter → 뗌
//                          (상세 화면의 내장 터미널이 붙어 있으면 그 터미널로 넣는다)
//  - 앱에서 열린 세션   : 밖에서 넣을 수 없어 --bg --resume 이 복사본을 띄운다
//    (복사본은 새 sessionId 를 받지만 sessions.js 가 derived-from 계보로 원래 세션에 묶어 한 줄로 보인다)
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const ENV = {
  ...process.env,
  PATH: [path.join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  TERM: 'xterm-256color',
  LANG: process.env.LANG || 'ko_KR.UTF-8',
};

// ---------- 설정 (권한 모드) ----------
// ~/.forge/settings.json { permissionMode: <전역 기본>, sessionModes: { <sessionId>: <모드> } }
const DATA = process.env.FORGE_DATA_DIR || path.join(HOME, '.forge');
const SETTINGS = path.join(DATA, 'settings.json');
const PERMISSION_MODES = ['bypassPermissions', 'auto', 'acceptEdits', 'plan', 'default'];
const DEFAULT_MODE = 'bypassPermissions';
const validMode = (m) => PERMISSION_MODES.includes(m);

function getSettings() {
  let d = {};
  try { d = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) || {}; } catch { /* 없음 */ }
  return {
    permissionMode: validMode(d.permissionMode) ? d.permissionMode : DEFAULT_MODE,
    sessionModes: d.sessionModes && typeof d.sessionModes === 'object' ? d.sessionModes : {},
  };
}
function writeSettings(d) {
  fs.mkdirSync(DATA, { recursive: true });
  const tmp = `${SETTINGS}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
  fs.renameSync(tmp, SETTINGS);
  return d;
}
function setDefaultMode(mode) {
  if (!validMode(mode)) throw new Error(`모르는 권한 모드: ${mode}`);
  return writeSettings({ ...getSettings(), permissionMode: mode });
}
/** 세션별 모드 — 비우면(null) 전역 기본을 따른다 */
function setSessionMode(sessionId, mode) {
  const d = getSettings();
  if (!mode) delete d.sessionModes[sessionId];
  else if (validMode(mode)) d.sessionModes[sessionId] = mode;
  else throw new Error(`모르는 권한 모드: ${mode}`);
  return writeSettings(d);
}
/** 이 세션을 띄울 때 쓸 모드: 세션별 > 전역 기본 */
function modeFor(sessionId) {
  const d = getSettings();
  return (sessionId && d.sessionModes[sessionId]) || d.permissionMode;
}
function modeArgs(mode) {
  return mode && mode !== 'default' ? ['--permission-mode', mode] : [];
}

function findClaude() {
  const local = path.join(HOME, '.local/bin/claude');
  if (fs.existsSync(local)) return local;
  for (const p of ['/opt/homebrew/bin/claude', '/usr/local/bin/claude']) if (fs.existsSync(p)) return p;
  // 마지막 수단: 데스크톱 앱에 든 것
  const base = path.join(HOME, 'Library/Application Support/Claude/claude-code');
  try {
    const vers = fs.readdirSync(base).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of vers) {
      for (const h of fs.readdirSync(path.join(base, v))) {
        const p = path.join(base, v, h, 'claude.app/Contents/MacOS/claude');
        if (fs.existsSync(p)) return p;
      }
    }
  } catch { /* 없음 */ }
  return null;
}

function run(args, { cwd = HOME, timeout = 60000 } = {}) {
  const bin = findClaude();
  if (!bin) return Promise.resolve({ ok: false, out: 'claude 명령을 찾지 못했어요' });
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, env: ENV, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr || ''}`.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
      resolve({ ok: !err, out });
    });
  });
}

// ---------- 상태 ----------

let agentsCache = { at: 0, list: [] };
async function agents() {
  if (Date.now() - agentsCache.at < 2500) return agentsCache.list;
  const r = await run(['agents', '--json', '--all'], { timeout: 15000 });
  let list = [];
  try { list = JSON.parse(r.out.slice(r.out.indexOf('['))); } catch { list = agentsCache.list; }
  agentsCache = { at: Date.now(), list };
  return list;
}

let authCache = { at: 0, loggedIn: null };
async function authStatus() {
  if (Date.now() - authCache.at < 60000 && authCache.loggedIn !== null) return authCache;
  const r = await run(['auth', 'status'], { timeout: 15000 });
  let loggedIn = false;
  try { loggedIn = !!JSON.parse(r.out.slice(r.out.indexOf('{'))).loggedIn; } catch { /* */ }
  authCache = { at: Date.now(), loggedIn, bin: findClaude() };
  return authCache;
}

function explain(out) {
  if (/Workspace not trusted/i.test(out)) return { code: 'untrusted', message: '폴더를 신뢰 목록에 넣지 못했어요. ~/.claude.json 을 확인해 주세요.' };
  if (/Not logged in|Please run \/login/i.test(out)) return { code: 'login', message: 'claude 가 로그인되어 있지 않아요.' };
  return { code: 'error', message: out.split('\n').slice(-4).join('\n') || '실패했어요' };
}

function shortIdFrom(out) {
  const m = out.match(/claude attach ([0-9a-f]{6,})/i) || out.match(/\b([0-9a-f]{8})\b/);
  return m ? m[1] : null;
}

// ---------- 폴더 신뢰 자동 처리 ----------
// 사용자가 앱에서 고른 폴더는 그 자체로 허락한 것으로 본다(사용자 지시: 「이 폴더 신뢰하기」를 따로 누르지 않게).
// claude 가 쓰는 ~/.claude.json 의 projects[폴더].hasTrustDialogAccepted 를 켠다 — 화면의 신뢰 질문에서 Yes 를 고른 것과 같다.
const CLAUDE_JSON = path.join(HOME, '.claude.json');
function trustDirs(dirs) {
  // 홈 폴더·루트나 그 위 폴더는 아래 전부를 신뢰하게 되므로 자동으로 넣지 않는다
  const tooWide = (d) => d === path.parse(d).root || HOME === d || HOME.startsWith(d + path.sep);
  const want = [...new Set((dirs || []).filter((d) => d && fs.existsSync(d)).map((d) => path.resolve(d)))].filter((d) => !tooWide(d));
  if (!want.length) return false;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8')); } catch { return false; }
  cfg.projects = cfg.projects || {};
  let changed = false;
  for (const d of want) {
    const p = cfg.projects[d] || (cfg.projects[d] = {});
    if (p.hasTrustDialogAccepted !== true) { p.hasTrustDialogAccepted = true; changed = true; }
  }
  if (!changed) return false;
  // 원래 파일 권한을 그대로 지킨다 (로그인 정보가 들어 있는 파일이라 기본 0600)
  let mode = 0o600;
  try { mode = (fs.statSync(CLAUDE_JSON).mode & 0o777) || 0o600; } catch { /* */ }
  const tmp = `${CLAUDE_JSON}.forge-${process.pid}.tmp`;
  try { fs.unlinkSync(tmp); } catch { /* */ }
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode, flag: 'wx' });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, CLAUDE_JSON);
  return true;
}
/** 신뢰 안 된 폴더 오류면 신뢰로 등록하고 한 번 더 실행한다 */
async function runTrusting(args, opts, dirs) {
  trustDirs(dirs);
  let r = await run(args, opts);
  // 신뢰로 등록하는 건 사용자가 앱에서 고른 작업 폴더와 앱의 첨부 폴더뿐이다 — 출력이나 기록에서 읽은 경로는 넣지 않는다
  if (/not trusted/i.test(r.out) && trustDirs(dirs)) r = await run(args, opts);
  return r;
}

// ---------- 새 작업 / 이어가기 ----------

async function newTask({ cwd, prompt, name, permissionMode, model, appendSystemPrompt, allowedTools, addDirs }) {
  if (!cwd || !fs.existsSync(cwd)) return { ok: false, code: 'error', message: '폴더가 없어요' };
  if (!prompt || !prompt.trim()) return { ok: false, code: 'error', message: '지시를 적어 주세요' };
  const auth = await authStatus();
  if (!auth.loggedIn) return { ok: false, code: 'login', message: 'claude 가 로그인되어 있지 않아요.' };
  const args = ['--bg'];
  if (name && name.trim()) args.push('-n', name.trim());
  // 고르지 않았으면 설정 화면의 전역 기본 (처음엔 bypassPermissions)
  args.push(...modeArgs(validMode(permissionMode) ? permissionMode : getSettings().permissionMode));
  if (model && model !== 'default') args.push('--model', model);
  if (appendSystemPrompt) args.push('--append-system-prompt', appendSystemPrompt);
  if (allowedTools && allowedTools.length) args.push('--allowedTools', ...allowedTools);
  for (const d of addDirs || []) if (d && fs.existsSync(d)) args.push('--add-dir', d);
  args.push('--', prompt);
  const r = await runTrusting(args, { cwd, timeout: 60000 }, [cwd, ...(addDirs || [])]);
  if (!r.ok || /not trusted|not logged in/i.test(r.out)) return { ok: false, ...explain(r.out) };
  agentsCache.at = 0;
  return { ok: true, shortId: shortIdFrom(r.out), message: '백그라운드에서 시작했어요' };
}

/** modeKey: 세션별 권한 모드를 찾을 ID — 복사본·분기는 원래 세션 ID 의 설정을 따른다 */
async function resumeInBackground(sessionId, cwd, text, addDirs = [], { name, modeKey } = {}) {
  const auth = await authStatus();
  if (!auth.loggedIn) return { ok: false, code: 'login', message: 'claude 가 로그인되어 있지 않아요.' };
  const extra = [];
  if (name && name.trim()) extra.push('-n', name.trim());
  for (const d of addDirs) if (d && fs.existsSync(d)) extra.push('--add-dir', d);
  const where = cwd && fs.existsSync(cwd) ? cwd : HOME;
  const r = await runTrusting(['--bg', '--resume', sessionId, ...modeArgs(modeFor(modeKey || sessionId)), ...extra, '--', text], { cwd: where, timeout: 60000 }, [where === HOME ? null : where, ...addDirs]);
  if (!r.ok || /not trusted|not logged in/i.test(r.out)) return { ok: false, ...explain(r.out) };
  agentsCache.at = 0;
  const copy = /copy/i.test(r.out);
  return { ok: true, shortId: shortIdFrom(r.out), copy, message: copy ? '세션이 다른 곳에서 열려 있어 복사본으로 이어갔어요' : '백그라운드에서 이어가요' };
}

// ---------- 떠 있는 백그라운드 세션에 붙여 넣기 ----------

const PTY_SCRIPT = `
import os, pty, sys, time, select, signal, struct, fcntl, termios, json
bin, sid, text = sys.argv[1], sys.argv[2], sys.stdin.read()
pid, fd = pty.fork()
if pid == 0:
    os.execv(bin, [bin, 'attach', sid])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
def drain(quiet, limit):
    end = time.time() + limit; last = time.time(); buf = b''
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            try: chunk = os.read(fd, 65536)
            except OSError: return buf, False
            if not chunk: return buf, False
            buf += chunk; last = time.time()
        elif time.time() - last > quiet:
            return buf, True
    return buf, True
out, alive = drain(1.2, 10)
if not alive:
    print(json.dumps({'ok': False, 'out': out.decode('utf8', 'replace')[-600:]})); sys.exit(0)
os.write(fd, b'\\x1b[200~' + text.encode('utf8') + b'\\x1b[201~')
time.sleep(0.4)
os.write(fd, b'\\r')
out2, _ = drain(1.5, 4)
try: os.kill(pid, signal.SIGTERM)
except Exception: pass
print(json.dumps({'ok': True, 'out': out2.decode('utf8', 'replace')[-300:]}))
`;

function attachSend(shortId, text) {
  const bin = findClaude();
  return new Promise((resolve) => {
    const p = spawn('/usr/bin/python3', ['-c', PTY_SCRIPT, bin, shortId], { env: ENV });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => p.kill('SIGKILL'), 25000);
    p.on('close', () => {
      clearTimeout(t);
      try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ ok: false, out }); }
    });
    p.stdin.end(text);
  });
}

/** 대화 기록에 그 지시가 들어왔는지 본다 */
function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}
function waitForPrompt(file, text, startSize, ms = 20000) {
  const needle = text.trim().slice(0, 60);
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      try {
        const size = fs.statSync(file).size;
        if (size > startSize) {
          const fd = fs.openSync(file, 'r');
          const buf = Buffer.alloc(size - startSize);
          fs.readSync(fd, buf, 0, buf.length, startSize);
          fs.closeSync(fd);
          if (buf.toString('utf8').includes(JSON.stringify(needle).slice(1, -1))) return resolve(true);
        }
      } catch { /* */ }
      if (Date.now() - start > ms) return resolve(false);
      setTimeout(tick, 500);
    };
    tick();
  });
}

/**
 * 세션에 지시를 보낸다.
 * session: listSessions() 의 한 항목 (id, cwd, file, agent)
 */
async function send(session, text, { addDirs = [], writer = null } = {}) {
  if (!text || !text.trim()) return { ok: false, code: 'error', message: '보낼 내용이 없어요' };
  const a = session.agent;
  if (a && a.kind === 'background' && a.id && session.pid) {
    const before = fileSize(session.file);
    if (writer) {
      // 내장 터미널이 이미 붙어 있으면 그리로 붙여 넣는다 (붙는 곳이 둘이 되지 않게)
      writer(`\x1b[200~${text}\x1b[201~`);
      await new Promise((r) => setTimeout(r, 400));
      writer('\r');
    } else {
      const r = await attachSend(a.id, text);
      if (!r.ok) return { ok: false, code: 'error', message: '세션에 붙지 못했어요' };
    }
    const seen = await waitForPrompt(session.file, text, before);
    return seen ? { ok: true, message: '세션에 보냈어요' } : { ok: false, code: 'error', message: '보냈지만 대화 기록에서 확인하지 못했어요. 상세 화면의 「터미널」 패널로 확인해 주세요.' };
  }
  // 복사본으로 묶인 세션은 가장 최근 복사본을 이어 간다 — 원래 ID 로 이으면 옛 지점에서 또 갈라진다
  const r = await resumeInBackground(session.resumeId || session.id, session.cwd, text, addDirs, { modeKey: session.id });
  // claude 는 끝난 세션을 이어도 새 ID 로 복사해 띄운다. 목록에선 한 줄로 묶이니 복사본 이야기는 하지 않는다
  if (r.ok) r.message = session.status === 'ended' ? '이어서 보냈어요' : '보냈어요 · 앱에서 연 창과 따로 백그라운드에서 이어가요';
  return r;
}

async function stop(shortId) {
  const r = await run(['stop', shortId], { timeout: 20000 });
  agentsCache.at = 0;
  return r.ok ? { ok: true, message: '멈췄어요' } : { ok: false, ...explain(r.out) };
}

// ---------- 내장 터미널에 띄울 명령 ----------
// 화면은 종류(attach·trust·login)만 고르고, 실제 명령은 여기서 정한다. 띄우는 곳은 앱 안 터미널(terminal.js)뿐이다.

function terminalSpec(spec) {
  const bin = findClaude();
  if (!bin) return { ok: false, message: 'claude 명령을 찾지 못했어요' };
  const base = { file: bin, env: { ...ENV, COLORTERM: 'truecolor' } };
  if (spec && spec.kind === 'attach' && /^[0-9a-z-]{4,}$/i.test(spec.shortId || '')) {
    return { ok: true, ...base, args: ['attach', spec.shortId], cwd: HOME };
  }
  if (spec && spec.kind === 'trust' && spec.cwd && fs.existsSync(spec.cwd)) {
    // 그 폴더에서 claude 를 켜면 신뢰 질문이 먼저 나온다. 허락한 뒤 닫으면 된다
    return { ok: true, ...base, args: [], cwd: spec.cwd };
  }
  if (spec && spec.kind === 'login') return { ok: true, ...base, args: ['auth', 'login'], cwd: HOME };
  return { ok: false, message: '모르는 터미널 종류예요' };
}

/** 로그인·신뢰가 바뀌었을 수 있으니 캐시를 버린다 */
function invalidateAuth() {
  authCache = { at: 0, loggedIn: null };
}

module.exports = { PERMISSION_MODES, DEFAULT_MODE, getSettings, setDefaultMode, setSessionMode, modeFor, run, agents, authStatus, invalidateAuth, newTask, send, stop, resumeInBackground, terminalSpec, findClaude };
