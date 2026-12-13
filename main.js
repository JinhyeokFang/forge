const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, Notification, shell, clipboard, dialog, protocol, net } = require('electron');
const fs = require('fs');
const { pathToFileURL } = require('url');
const path = require('path');
const os = require('os');
const term = require('./terminal'); // 앱 안 내장 터미널 (node-pty, 핫 리로드 대상 아님)

// ---------- 핫 리로드 ----------
// 설치된 앱은 화면(renderer/)과 세션·팀·실행 모듈을 ~/.forge/live 에서 읽는다.
// scripts/deploy.sh 가 그 폴더를 바꿔 끼우고 ~/.forge/live-version 을 쓰면, 앱이 다시 켜지지 않고 모듈과 화면만 새로 읽는다.
// main.js·preload.js 가 바뀌면 deploy.sh 가 알아서 전체 재설치를 한다.
// 환경 변수는 FORGE_* 로 받는다
const envOf = (k) => process.env[`FORGE_${k}`];
const DATA_DIR = envOf('DATA_DIR') || path.join(os.homedir(), '.forge');
const LIVE_DIR = path.join(DATA_DIR, 'live');
const LIVE_MARK = path.join(DATA_DIR, 'live-version');
const HOT_MODULES = ['sessions', 'runner', 'teams', 'usage', 'limits'];
function codeRoot() {
  return app.isPackaged && !envOf('NO_LIVE') && fs.existsSync(path.join(LIVE_DIR, 'renderer', 'index.html')) ? LIVE_DIR : __dirname;
}
let S, runner, teams, U, L;
function loadModules() {
  const root = codeRoot();
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(LIVE_DIR + path.sep) || HOT_MODULES.some((h) => k === path.join(__dirname, `${h}.js`))) delete require.cache[k];
  }
  S = require(path.join(root, 'sessions.js'));
  runner = require(path.join(root, 'runner.js'));
  teams = require(path.join(root, 'teams.js'));
  U = require(path.join(root, 'usage.js'));
  L = require(path.join(root, 'limits.js'));
}
loadModules();
function liveVersion() {
  try { return fs.readFileSync(LIVE_MARK, 'utf8').trim(); } catch { return null; }
}
let currentVersion = liveVersion();
function hotReload() {
  const v = liveVersion();
  if (!v || v === currentVersion) return;
  currentVersion = v;
  try {
    loadModules();
    installTeamCli();
    prevStatus = new Map(latest.map((x) => [x.id, x.status]));
    if (win && !win.isDestroyed()) {
      win.webContents.once('did-finish-load', () => win.webContents.send('hot-reloaded', v));
      win.webContents.reloadIgnoringCache();
    }
    setTimeout(poll, 300);
    fs.appendFileSync(path.join(DATA_DIR, 'hot.log'), `${new Date().toISOString()} 핫 리로드 ${v} (pid ${process.pid})\n`);
  } catch (e) {
    console.error('핫 리로드 실패', e);
  }
}
/** 팀장 세션이 쓰는 forge-team 명령을 이 앱을 가리키게 쓴다.
 *  개발 중 실행(npx electron .)은 작업 폴더를 가리키게 덮어써 그 폴더가 지워지면 팀장이 팀원을 못 띄우므로,
 *  설치된 앱이거나 데이터 폴더를 따로 쓸 때(FORGE_DATA_DIR)만 쓴다 */
function installTeamCli() {
  if (!app.isPackaged && !envOf('DATA_DIR')) return;
  try { teams.installCli(process.execPath, path.join(codeRoot(), 'cli.js')); } catch (e) { console.error('forge-team 설치 실패', e); }
}
function watchLive() {
  if (!app.isPackaged) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let t = null;
  fs.watch(DATA_DIR, (_ev, name) => {
    if (name !== 'live-version') return;
    clearTimeout(t);
    t = setTimeout(hotReload, 400);
  });
}

const POLL_MS = 3000;
const ATTACH_DIR = path.join(DATA_DIR, 'attachments');
const MEDIA_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|svg|mp4|mov|m4v|webm)$/i;

// 화면에서 쓰는 주소: forge-img://img/<key> (대화 기록 속 이미지), forge-file://local/<경로> (이 Mac 의 그림·동영상)
protocol.registerSchemesAsPrivileged([
  { scheme: 'forge-img', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: 'forge-file', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);
function registerProtocols() {
  protocol.handle('forge-img', (req) => {
    const key = new URL(req.url).pathname.replace(/^\//, '');
    const img = S.getImage(key);
    if (!img) return new Response('없음', { status: 404 });
    return new Response(img.buf, { headers: { 'content-type': img.mime, 'cache-control': 'max-age=3600', 'access-control-allow-origin': '*' } });
  });
  protocol.handle('forge-file', async (req) => {
    const p = decodeURIComponent(new URL(req.url).pathname);
    if (!MEDIA_EXT.test(p) || !fs.existsSync(p)) return new Response('없음', { status: 404 });
    // 캔버스로 프레임을 뽑을 수 있게 출처 허용을 붙인다
    const res = await net.fetch(pathToFileURL(p).toString(), { headers: req.headers });
    const headers = new Headers(res.headers);
    headers.set('access-control-allow-origin', '*');
    return new Response(res.body, { status: res.status, headers });
  });
}
const STATUS_KO = { needsInput: '입력 필요', working: '작업 중', idle: '대기', ended: '종료됨' };

let win = null;
let tray = null;
let latest = [];
let latestUsage = null; // 개요 화면의 사용량 (세션별 상세는 latest[i].usage)
let latestLimits = null; // 요금제 한도(5시간·주간) — 마지막으로 성공한 값에 최근 오류를 덧붙인다
let prevStatus = new Map();
let quitting = false;

function createWindow() {
  if (win) { win.show(); win.focus(); return win; }
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 860,
    minHeight: 520,
    title: 'Forge',
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#00000000',
    vibrancy: 'sidebar',
    webPreferences: {
      backgroundThrottling: !envOf('SMOKE'),
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(codeRoot(), 'renderer', 'index.html'));
  // 화면을 새로 읽으면 (핫 리로드 등) 이전 화면의 내장 터미널은 주인이 없어지니 닫는다
  win.webContents.on('did-start-loading', () => term.closeAll());
  if (envOf('SMOKE')) smoke(win);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) {
      e.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });
  // 창을 닫아도 메뉴 막대에 남는다
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); if (app.dock) app.dock.hide(); }
  });
  win.on('show', () => { if (app.dock) app.dock.show(); });
  win.on('closed', () => { win = null; });
  return win;
}

/** FORGE_SMOKE=<png 경로> — 화면을 띄워 콘솔 오류를 모으고 찍은 뒤 끈다 (FORGE_SMOKE_JS: 찍기 전 실행할 코드) */
function smoke(w) {
  const errors = [];
  const qa = [];
  w.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 3) errors.push(e.message);
    else if (String(e.message).startsWith('[QA]')) qa.push(e.message);
  });
  w.webContents.on('did-start-navigation', (d) => qa.push(`[QA] 이동 시작 ${d.url.split('/').pop()} 같은문서=${d.isSameDocument}`));
  w.webContents.on('render-process-gone', (_e, d) => errors.push(`렌더러 종료 ${d.reason}`));
  w.webContents.once('did-finish-load', async () => {
    await new Promise((r) => setTimeout(r, 3500));
    try {
      if (envOf('SMOKE_JS')) await w.webContents.executeJavaScript(envOf('SMOKE_JS'));
      await new Promise((r) => setTimeout(r, Number(envOf('SMOKE_WAIT') || 1500)));
      // 창이 가려져 있으면 다시 그리지 않아 예전 화면이 찍힌다 — 앞으로 올리고 새로 그리게 한다
      w.show(); w.focus(); w.webContents.invalidate();
      await new Promise((r) => setTimeout(r, 400));
      const img = await w.webContents.capturePage();
      fs.writeFileSync(envOf('SMOKE'), img.toPNG());
    } catch (e) { errors.push(String(e)); }
    console.log(JSON.stringify({ smoke: true, errors, qa }, null, 1));
    quitting = true;
    app.exit(errors.length ? 1 : 0);
  });
}

function showSession(id) {
  const w = createWindow();
  w.show();
  w.focus();
  w.webContents.send('open-session', id);
}

function counts(list) {
  const c = { needsInput: 0, working: 0, idle: 0, ended: 0 };
  for (const s of list) c[s.status]++;
  return c;
}

function updateTray() {
  if (!tray) return;
  const c = counts(latest.filter((s) => !s.hidden));
  const parts = [];
  if (c.working) parts.push(`● ${c.working}`);
  if (c.needsInput) parts.push(`? ${c.needsInput}`);
  tray.setTitle(parts.length ? `Forge ${parts.join('  ')}` : 'Forge', { fontType: 'monospacedDigit' });
  tray.setToolTip(`작업 중 ${c.working} · 입력 필요 ${c.needsInput} · 대기 ${c.idle}`);

  const active = latest.filter((s) => s.status !== 'ended' && !s.hidden).slice(0, 12);
  const items = active.map((s) => ({
    label: `${s.status === 'needsInput' ? '❓' : s.status === 'working' ? '●' : '○'}  ${s.title.slice(0, 48)}`,
    sublabel: `${STATUS_KO[s.status]} · ${s.cwdShort}`,
    click: () => showSession(s.id),
  }));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Forge 열기', click: () => createWindow().show() },
    { label: '새 작업…', accelerator: 'CommandOrControl+N', click: () => { const w = createWindow(); w.show(); w.webContents.send('new-task'); } },
    { type: 'separator' },
    ...(items.length ? items : [{ label: '떠 있는 세션 없음', enabled: false }]),
    { type: 'separator' },
    {
      label: '로그인 시 자동 실행',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, openAsHidden: true }),
    },
    { label: '종료', role: 'quit' },
  ]));
}

function notifyChanges(list) {
  const first = prevStatus.size === 0;
  const next = new Map();
  for (const s of list) {
    next.set(s.id, s.status);
    if (first) continue;
    const before = prevStatus.get(s.id);
    if (before === s.status || !Notification.isSupported()) continue;
    let body = null;
    if (s.status === 'needsInput') body = s.pendingQuestion || s.waitingFor || '답을 기다리고 있어요';
    else if (before === 'working' && s.status === 'idle') body = (s.lastText || '작업을 마쳤어요').replace(/\s+/g, ' ').slice(0, 140);
    if (!body) continue;
    const n = new Notification({ title: `${STATUS_KO[s.status]} · ${s.title}`, body, silent: false });
    n.on('click', () => showSession(s.id));
    n.show();
  }
  prevStatus = next;
}

/** claude agents 결과를 붙인다 — 백그라운드 세션의 상태(blocked 등)와 짧은 ID */
function mergeAgents(list, ags) {
  const byId = new Map();
  for (const a of ags) {
    const prev = byId.get(a.sessionId);
    if (!prev || (a.startedAt || 0) > (prev.startedAt || 0)) byId.set(a.sessionId, a);
  }
  for (const s of list) {
    // 복사본으로 묶인 세션은 지금 쓰는 복사본의 job 을 먼저, 없으면 묶인 다른 ID 의 job 을 붙인다
    const ids = [s.resumeId || s.id, ...(s.copies || [s.id])];
    const a = ids.map((id) => byId.get(id)).find(Boolean);
    s.agent = a ? { id: a.id || null, kind: a.kind, status: a.status || null, state: a.state || null } : null;
    if (a && s.status !== 'ended') {
      if (a.state === 'blocked' || a.waitingFor) s.status = 'needsInput';
      else if (a.status === 'busy') s.status = 'working';
    }
    if (s.status === 'ended') s.sendMode = 'resume';
    else if (a && a.kind === 'background' && a.id) s.sendMode = 'attach';
    else s.sendMode = 'copy';
  }
  const rank = { needsInput: 0, working: 1, idle: 2, ended: 3 };
  list.sort((x, y) => rank[x.status] - rank[y.status] || (y.lastAt || 0) - (x.lastAt || 0));
  return list;
}

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const list = S.listSessions({ days: 7 });
    let ags = [];
    try { ags = await runner.agents(); } catch { /* claude 없음 */ }
    latest = mergeAgents(list, ags);
    const m = teams.resolvePending(ags);
    for (const s of latest) {
      const ids = [s.id, ...(s.copies || []), s.resumeId].filter(Boolean);
      const pick = (map) => (map ? ids.map((id) => map[id]).find(Boolean) || null : null);
      s.member = pick(m.bySession);
      s.autoTitle = s.title;
      const name = pick(m.names);
      if (name) { s.title = name; s.renamed = true; }
    }
    const st = runner.getSettings();
    for (const s of latest) s.modeOverride = st.sessionModes[s.id] || null;
    attachUsage(latest);
    notifyChanges(latest);
    updateTray();
    if (win && !win.isDestroyed()) win.webContents.send('sessions', latest);
  } catch (e) {
    console.error('poll failed', e);
  } finally {
    polling = false;
  }
}

/** 토큰 사용량을 세션마다 붙이고 개요용 합계를 만든다. 파일이 그대로면 다시 읽지 않아 가볍다 */
function attachUsage(list) {
  try {
    const o = U.overview({ days: 7 });
    for (const s of list) s.usage = U.compact(o.sessions[s.resumeId || s.id] || (s.file ? U.sessionUsage(s.file) : null));
    const titles = new Map();
    for (const s of list) for (const id of s.copies || [s.id]) titles.set(id, s);
    const { sessions, ...rest } = o;
    // 복사본은 앞 기록을 그대로 담고 있어 더하면 겹친다 — 묶인 세션마다 가장 큰 한 줄만 남긴다
    const seen = new Set();
    rest.ranking = rest.ranking.filter((r) => {
      const s = titles.get(r.id);
      const key = s ? s.id : r.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map((r) => {
      const s = titles.get(r.id);
      return { ...r, id: s ? s.id : r.id, title: s ? s.title : null, status: s ? s.status : 'ended', cwdShort: s ? s.cwdShort : '' };
    });
    latestUsage = rest;
  } catch (e) {
    console.error('사용량 계산 실패', e);
  }
}

// ---------- 요금제 한도 ----------
const LIMITS_MS = 5 * 60 * 1000; // 이 주기로 다시 묻는다
const LIMITS_STALE_MS = 2 * 60 * 1000; // 화면이 볼 때 이보다 오래됐으면 다시 묻는다
let limitsInFlight = null;
function refreshLimits() {
  if (limitsInFlight) return limitsInFlight;
  limitsInFlight = (async () => {
    let r;
    try { r = await L.fetchLimits({ bin: runner.findClaude() }); } catch (e) { r = { ok: false, at: Date.now(), error: String(e) }; }
    // 실패하면 예전 값을 그대로 보이고 오류만 붙인다 — 숫자가 깜빡 사라지지 않게
    latestLimits = r.ok ? r : latestLimits && latestLimits.ok ? { ...latestLimits, at: r.at, error: r.error, staleSince: latestLimits.staleSince || latestLimits.at } : r;
    if (win && !win.isDestroyed()) win.webContents.send('limits', latestLimits);
    return latestLimits;
  })().finally(() => { limitsInFlight = null; });
  return limitsInFlight;
}

function sessionById(id) {
  return latest.find((s) => s.id === id) || latest.find((s) => s.copies && s.copies.includes(id)) || null;
}
async function after(result) {
  setTimeout(poll, 800);
  return result;
}

ipcMain.handle('sessions:list', () => latest);
ipcMain.handle('usage:overview', () => latestUsage);
ipcMain.handle('limits:get', () => {
  // 화면이 볼 때 오래됐으면 새로 묻는다 (답은 'limits' 이벤트로 온다)
  if (!latestLimits || Date.now() - latestLimits.at > LIMITS_STALE_MS) refreshLimits();
  return latestLimits;
});
ipcMain.handle('limits:refresh', () => refreshLimits());
// 닫기 = 목록에서 숨기기. 대화 기록은 건드리지 않는다
ipcMain.handle('sessions:hide', (_e, ids) => {
  const list = (Array.isArray(ids) ? ids : [ids]).filter((x) => typeof x === 'string');
  const activity = {};
  for (const id of list) { const s = sessionById(id); if (s) activity[id] = s.activityAt || s.lastAt; }
  S.hideSessions(list, activity);
  for (const s of latest) if (list.includes(s.id)) s.hidden = true;
  setTimeout(poll, 50);
  return { ok: true, count: list.length };
});
ipcMain.handle('sessions:unhide', (_e, ids) => {
  const list = (Array.isArray(ids) ? ids : [ids]).filter((x) => typeof x === 'string');
  S.unhideSessions(list);
  for (const s of latest) if (list.includes(s.id)) s.hidden = false;
  setTimeout(poll, 50);
  return { ok: true };
});
ipcMain.handle('sessions:timeline', (_e, id, limit) => S.timeline(id, limit ? { limit } : undefined));
ipcMain.handle('shell:openFolder', (_e, p) => (p ? shell.openPath(p) : null));
ipcMain.handle('clipboard:write', (_e, text) => clipboard.writeText(String(text)));
ipcMain.handle('claude:auth', () => runner.authStatus());
ipcMain.handle('app:home', () => os.homedir());
ipcMain.handle('app:version', () => ({ live: currentVersion, root: codeRoot() === LIVE_DIR ? 'live' : 'bundle' }));

/** 첨부 → 지시 끝에 붙일 안내. Claude 가 Read 도구로 그림을 연다 */
function withAttachments(text, attachments) {
  const list = (attachments || []).filter((a) => a && a.path);
  if (!list.length) return text;
  const lines = ['', '', '---', '첨부 파일 (Read 도구로 열어서 보세요):'];
  for (const a of list) {
    if (a.kind === 'video') {
      lines.push(`- 동영상 ${a.name}: ${a.path}`);
      if (a.frames && a.frames.length) {
        lines.push(`  동영상은 직접 볼 수 없으니 뽑아 둔 프레임 ${a.frames.length}장을 순서대로 보세요 (${a.frameNote || ''}):`);
        for (const f of a.frames) lines.push(`  - ${f}`);
      }
    } else lines.push(`- ${a.kind === 'image' ? '이미지' : '파일'} ${a.name}: ${a.path}`);
  }
  return `${text || ''}${lines.join('\n')}`;
}
function safeName(n) {
  return String(n || 'file').replace(/[^\w.가-힣-]+/g, '_').slice(-80);
}
function attachDirToday() {
  const d = new Date();
  const dir = path.join(ATTACH_DIR, `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const rand = () => Math.random().toString(36).slice(2, 8);
ipcMain.handle('attach:saveBytes', (_e, name, bytes) => {
  const p = path.join(attachDirToday(), `${rand()}-${safeName(name)}`);
  fs.writeFileSync(p, Buffer.from(bytes));
  return { path: p, url: `forge-file://local${encodeURI(p)}` };
});
ipcMain.handle('attach:copyFile', (_e, src) => {
  if (!src || !fs.existsSync(src)) return null;
  const p = path.join(attachDirToday(), `${rand()}-${safeName(path.basename(src))}`);
  fs.copyFileSync(src, p);
  return { path: p, url: `forge-file://local${encodeURI(p)}` };
});
ipcMain.handle('attach:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '이미지·동영상', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'mp4', 'mov', 'm4v', 'webm'] }],
  });
  return r.canceled ? [] : r.filePaths;
});

// ---------- 설정 (권한 모드) ----------
ipcMain.handle('settings:get', () => ({ ...runner.getSettings(), modes: runner.PERMISSION_MODES }));
ipcMain.handle('settings:setDefaultMode', (_e, mode) => {
  try { runner.setDefaultMode(mode); return { ok: true, settings: runner.getSettings() }; } catch (e) { return { ok: false, message: e.message }; }
});
ipcMain.handle('settings:setSessionMode', (_e, sessionId, mode) => {
  try { runner.setSessionMode(sessionId, mode || null); setTimeout(poll, 50); return { ok: true, settings: runner.getSettings() }; } catch (e) { return { ok: false, message: e.message }; }
});

// ---------- 팀 ----------
ipcMain.handle('teams:list', () => ({ teams: teams.listTeams(), presets: teams.PRESETS }));
ipcMain.handle('teams:save', (_e, t) => {
  try { return { ok: true, team: teams.saveTeam(t) }; } catch (e) { return { ok: false, message: e.message }; }
});
ipcMain.handle('rename', (_e, kind, ids, name) => {
  try {
    if (kind === 'team') teams.renameTeam(ids[0], name);
    else if (kind === 'role') teams.renameRole(ids[0], ids[1], name);
    else if (kind === 'session') teams.setSessionName(ids[0], name);
    else throw new Error('모르는 이름');
    setTimeout(poll, 50);
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e.message };
  }
});
ipcMain.handle('teams:delete', (_e, id) => { teams.deleteTeam(id); setTimeout(poll, 200); return { ok: true }; });
ipcMain.handle('teams:assign', (_e, sessionId, teamId, roleId) => { teams.assign(sessionId, teamId, roleId); setTimeout(poll, 100); return { ok: true }; });
ipcMain.handle('teams:start', async (_e, { teamId, roleId, prompt, attachments, cwd }) => {
  try {
    const { opts, role } = teams.taskOptions(teamId, roleId, withAttachments(prompt, attachments), { cwd });
    opts.addDirs = [ATTACH_DIR];
    const r = await runner.newTask(opts);
    if (r.ok) { teams.addPending(r.shortId, teamId, role.id); r.message = `「${role.name}」 역할로 시작했어요`; }
    return after(r);
  } catch (e) {
    return { ok: false, code: 'error', message: e.message };
  }
});
ipcMain.handle('claude:send', async (_e, id, text, attachments) => {
  const s = sessionById(id);
  if (!s) return { ok: false, message: '세션을 찾지 못했어요' };
  const writer = s.agent && s.agent.id ? term.attachedWriter(s.agent.id) : null;
  // 첨부 폴더는 첨부가 있을 때만 넘긴다 — 그 폴더가 신뢰되지 않았으면 글만 보내는 것까지 실패한다
  const hasFiles = (attachments || []).some((a) => a && a.path);
  return after(await runner.send(s, withAttachments(text, attachments), { addDirs: hasFiles ? [ATTACH_DIR] : [], writer }));
});
// ---------- 수정해서 다시 보내기 · 기록 지우기 ----------

/** 떠 있는 세션이면 멈춘다 — 원래 세션과 복사본 가운데 떠 있는 것 모두. 백그라운드 세션만 멈출 수 있다.
 *  앱·터미널에서 연 세션은 거기서 닫아야 한다 */
async function ensureStopped(s) {
  const ids = new Set([s.id, s.resumeId, ...(s.copies || [])].filter(Boolean));
  let ags = [];
  try { ags = (await runner.agents()).filter((a) => ids.has(a.sessionId) && a.pid && (() => { try { process.kill(a.pid, 0); return true; } catch { return false; } })()); } catch { /* */ }
  if (s.status !== 'ended' && s.pid && !ags.some((a) => a.pid === s.pid)) {
    if (!(s.agent && s.agent.kind === 'background' && s.agent.id)) {
      return { ok: false, code: 'error', message: 'Claude 앱이나 터미널에서 열려 있는 세션이에요. 그쪽에서 닫은 뒤에 지울 수 있어요.' };
    }
    ags.push({ id: s.agent.id, pid: s.pid, kind: 'background' });
  }
  if (ags.some((a) => a.kind !== 'background' || !a.id)) {
    return { ok: false, code: 'error', message: 'Claude 앱이나 터미널에서 열려 있는 세션이에요. 그쪽에서 닫은 뒤에 지울 수 있어요.' };
  }
  for (const a of ags) {
    const r = await runner.stop(a.id);
    if (!r.ok) return r;
  }
  for (const a of ags) {
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) {
      try { process.kill(a.pid, 0); await new Promise((res) => setTimeout(res, 250)); } catch { gone = true; }
    }
    if (!gone) return { ok: false, code: 'error', message: '세션을 멈추지 못했어요. 잠시 뒤 다시 해 주세요.' };
  }
  return { ok: true };
}
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');

ipcMain.handle('claude:editResend', async (_e, id, uuid, text) => {
  const s = sessionById(id);
  if (!s || !s.file) return { ok: false, message: '세션을 찾지 못했어요' };
  if (!text || !text.trim()) return { ok: false, message: '보낼 내용이 없어요' };
  const newId = require('crypto').randomUUID();
  const base = (s.title || '세션').replace(/\s*\(수정( \d+)?\)$/, '');
  const name = `${base} (수정)`;
  let f;
  try { f = S.forkTranscript(s.file, uuid, newId, { title: name }); } catch (e) { return { ok: false, message: `기록을 복사하지 못했어요: ${e.message}` }; }
  if (!f.ok) return f;
  let r;
  if (f.empty) {
    // 첫 말을 고쳤다 — 앞에 이어 갈 대화가 없으니 같은 폴더에서 새로 시작한다
    r = await runner.newTask({ cwd: s.cwd, prompt: text, name, permissionMode: runner.modeFor(s.id), addDirs: [ATTACH_DIR] });
    if (r.ok) r.message = '첫 메시지를 고쳐 새 세션으로 시작했어요';
  } else {
    r = await runner.resumeInBackground(newId, s.cwd, text, [ATTACH_DIR], { name, modeKey: s.id });
    if (!r.ok) { try { fs.unlinkSync(f.file); } catch { /* */ } return after(r); }
    r.newId = newId;
    r.message = '그 지점에서 갈라진 새 세션으로 보냈어요. 원래 대화는 그대로예요';
    if (s.member && s.member.teamId) teams.assign(newId, s.member.teamId, s.member.roleId);
  }
  return after(r);
});

ipcMain.handle('sessions:rewind', async (_e, id, uuid) => {
  const s = sessionById(id);
  if (!s || !s.file) return { ok: false, message: '세션을 찾지 못했어요' };
  const st = await ensureStopped(s);
  if (!st.ok) return st;
  // 복사본(원래 + 이어 갈 때 생긴 사본)이 모두 그 말을 담고 있다 — 하나만 자르면 다른 사본이 다시 보인다
  const files = [...new Set([s.file, ...S.groupFiles(s.copies || [s.id])])].filter((f) => S.hasTurn(f, uuid));
  if (!files.length) return { ok: false, message: '그 메시지를 대화 기록에서 찾지 못했어요' };
  // 원본을 통째로 휴지통에 남긴다 — Finder 휴지통에서 「되돌려 놓기」하면 .bak 으로 돌아온다
  for (const f of files) {
    const backup = `${f}.${stamp()}.rewind.bak`;
    try {
      fs.copyFileSync(f, backup);
      await shell.trashItem(backup);
    } catch (e) {
      try { fs.unlinkSync(backup); } catch { /* */ }
      return { ok: false, message: `원본을 휴지통에 넣지 못해 지우지 않았어요: ${e.message}` };
    }
  }
  let main = null;
  for (const f of files) {
    const r = S.truncateTranscript(f, uuid);
    if (!r.ok) return r;
    if (f === s.file) main = r;
    if (r.empty) { try { await shell.trashItem(f); } catch { /* */ } }
  }
  main = main || { removedTurns: 0, empty: false };
  // 남은 사본에 대화가 하나도 없으면 세션이 통째로 사라진 것
  const left = S.groupFiles(s.copies || [s.id]);
  const emptied = !left.length;
  latest = latest.filter((x) => !(emptied && x.id === id));
  return after({ ok: true, emptied, message: emptied ? '대화가 모두 지워져 세션을 휴지통으로 옮겼어요' : `메시지 ${main.removedTurns}개와 그 뒤 기록을 지웠어요 · 원본은 휴지통에 있어요` });
});

ipcMain.handle('sessions:trash', async (_e, id) => {
  const s = sessionById(id);
  if (!s || !s.file) return { ok: false, message: '세션을 찾지 못했어요' };
  // 멈출 수 있으면 멈추고, Claude 앱·터미널에서 열린 세션처럼 못 멈추는 세션도 막지 않고 지운다
  await ensureStopped(s).catch(() => null);
  const live = S.readLive();
  // 백그라운드에 남아 있는 다른 복사본도 멈춘다 (안 멈추면 지운 뒤 기록을 다시 써서 되살아난다)
  for (const c of s.copies || []) {
    const l = live.get(c);
    if (l && l.kind === 'bg' && c !== (s.agent && s.agent.id && s.resumeId)) await runner.stop(l.jobId || c.slice(0, 8)).catch(() => null);
  }
  // 이어 보내며 생긴 복사본까지 모두 지운다 — 지금 파일만 지우면 원래 세션이 목록에 다시 나타난다
  const files = S.transcriptFilesOf([...(s.copies || []), s.id, s.resumeId], s.file);
  if (!files.includes(s.file)) files.push(s.file);
  try {
    for (const f of files) {
      if (fs.existsSync(f)) await shell.trashItem(f);
      // 서브에이전트 기록 등 같은 이름의 폴더도 함께
      const dir = f.replace(/\.jsonl$/, '');
      if (fs.existsSync(dir)) await shell.trashItem(dir);
    }
  } catch (e) {
    return { ok: false, message: `휴지통으로 옮기지 못했어요: ${e.message}` };
  }
  // 다른 곳에서 열린 세션이 기록을 다시 써도 목록에 돌아오지 않게 영구히 숨긴다
  const gone = [id, ...(s.copies || [])];
  S.hideSessions(gone, Object.fromEntries(gone.map((x) => [x, Number.MAX_SAFE_INTEGER])));
  latest = latest.filter((x) => x.id !== id);
  return after({ ok: true, message: '세션을 삭제했어요 (기록은 휴지통에 있어요)' });
});

ipcMain.handle('claude:newTask', async (_e, opts) => {
  const { attachments, ...rest } = opts || {};
  return after(await runner.newTask({ ...rest, prompt: withAttachments(rest.prompt, attachments), addDirs: [ATTACH_DIR] }));
});
ipcMain.handle('claude:stop', async (_e, shortId) => after(await runner.stop(shortId)));
// ---------- 내장 터미널 ----------
// spec: { kind: 'attach', shortId } | { kind: 'trust', cwd } | { kind: 'login' }
ipcMain.handle('term:open', (e, key, spec, size) => {
  const cmd = runner.terminalSpec(spec);
  if (!cmd.ok) return cmd;
  const r = term.open(e.sender, String(key), cmd, spec, size || {});
  if (r.ok && spec.kind !== 'attach') {
    // 로그인·신뢰가 끝나면 상태를 다시 읽는다
    term.onExit(String(key), () => { runner.invalidateAuth(); setTimeout(poll, 300); });
  }
  return r;
});
ipcMain.on('term:write', (_e, key, data) => term.write(String(key), data));
ipcMain.on('term:resize', (_e, key, cols, rows) => term.resize(String(key), cols, rows));
ipcMain.handle('term:close', (_e, key) => {
  term.close(String(key));
  runner.invalidateAuth();
  return true;
});
ipcMain.handle('folders:recent', () => {
  const seen = new Set();
  const out = [];
  for (const s of [...latest].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))) {
    if (!s.cwd || s.cwdShort === '폴더 없음' || seen.has(s.cwd)) continue;
    seen.add(s.cwd);
    out.push({ path: s.cwd, label: s.cwdShort });
    if (out.length >= 12) break;
  }
  return out;
});
ipcMain.handle('folders:pick', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: require('os').homedir() });
  return r.canceled ? null : r.filePaths[0];
});

app.whenReady().then(() => {
  app.setName('Forge');
  registerProtocols();
  fs.mkdirSync(ATTACH_DIR, { recursive: true });
  installTeamCli();
  watchLive();
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png')));
  tray.on('click', () => tray.popUpContextMenu());
  poll();
  setInterval(poll, POLL_MS);
  refreshLimits();
  setInterval(refreshLimits, LIMITS_MS);
  createWindow();
});

app.on('before-quit', () => { quitting = true; term.closeAll(); });
process.on('SIGTERM', () => { quitting = true; app.quit(); });
app.on('activate', () => createWindow().show());
app.on('window-all-closed', () => { /* 메뉴 막대에 남는다 */ });
