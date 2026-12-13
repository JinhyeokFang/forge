// Claude Code 세션 읽기 — Electron 없이도 돈다 (scripts/selftest.js 로 확인)
//
// 두 곳을 읽는다.
//  - ~/.claude/sessions/<pid>.json : 지금 떠 있는 세션. status(busy/idle), waitingFor, name, cwd
//  - ~/.claude/projects/<폴더>/<id>.jsonl : 대화 기록. 제목·첫 지시·마지막 말·타임라인
const fs = require('fs');
const path = require('path');
const os = require('os');

const CLAUDE_DIR = process.env.FORGE_CLAUDE_DIR || path.join(os.homedir(), '.claude');
const LIVE_DIR = path.join(CLAUDE_DIR, 'sessions');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 2 * 1024 * 1024;
const TIMELINE_BYTES = 6 * 1024 * 1024;

// ---------- 파일 읽기 ----------

function readSlice(file, start, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** 파일 끝에서 maxBytes 만큼 읽어 줄 단위 JSON 으로 — 잘린 첫 줄은 버린다 */
function readRecords(file, size, { fromStart = false, maxBytes = TAIL_BYTES } = {}) {
  const start = fromStart ? 0 : Math.max(0, size - maxBytes);
  const length = Math.min(size - start, maxBytes);
  if (length <= 0) return [];
  const text = readSlice(file, start, length);
  const lines = text.split('\n');
  if (start > 0) lines.shift();
  if (fromStart && start + length < size) lines.pop();
  const out = [];
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    try { out.push(JSON.parse(line)); } catch { /* 쓰는 중인 마지막 줄 */ }
  }
  return out;
}

// ---------- 텍스트 다듬기 ----------

const HIDDEN_TAGS = /<(system-reminder|command-message|command-args|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr)>[\s\S]*?<\/(system-reminder|command-message|command-args|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr)>/g;

function cleanUserText(text) {
  if (!text) return '';
  // 떠 있는 세션에 붙여 넣은 말(Forge 가 보낸 지시 포함)은 <pasted_content> 로 감싸여 남는다 — 안의 내용이 사용자가 보낸 말이다
  let t = text.replace(/<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/g, (_, c) => c.trim());
  t = t.replace(HIDDEN_TAGS, '');
  t = t.replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, (_, c) => `$ ${c.trim()}`);
  t = t.replace(/<command-name>([\s\S]*?)<\/command-name>/g, (_, c) => c.trim());
  t = t.replace(/<[a-z-]+-event>[\s\S]*?<\/[a-z-]+-event>/g, '');
  return t.trim();
}

function blocksOf(rec) {
  const c = rec.message && rec.message.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
}

function userTextOf(rec) {
  const texts = blocksOf(rec).filter((b) => b.type === 'text').map((b) => b.text);
  return cleanUserText(texts.join('\n'));
}

/** 작업 중에 보낸 말 — 일반 user 줄이 아니라 attachment(queued_command) 로 남는다 */
function queuedPromptOf(rec) {
  if (rec.type !== 'attachment' || rec.isSidechain) return null;
  const a = rec.attachment;
  if (!a || a.type !== 'queued_command' || typeof a.prompt !== 'string') return null;
  if (a.commandMode && a.commandMode !== 'prompt') return null;
  const text = cleanUserText(a.prompt);
  return text || null;
}

/** 아직 처리되지 않고 대기열에 남은 말 */
function pendingQueue(recs) {
  const q = [];
  for (const r of recs) {
    if (r.type !== 'queue-operation') continue;
    if (r.operation === 'enqueue' && typeof r.content === 'string') q.push({ text: r.content, at: r.timestamp ? Date.parse(r.timestamp) : null });
    else if (r.operation === 'dequeue' || r.operation === 'remove' || r.operation === 'popAll') {
      if (typeof r.content === 'string') {
        const i = q.findIndex((x) => x.text === r.content);
        if (i >= 0) q.splice(i, 1);
      } else if (r.operation === 'popAll') q.length = 0;
      else q.shift();
    }
  }
  return q.map((x) => ({ ...x, text: cleanUserText(x.text) })).filter((x) => x.text);
}

function isRealUserTurn(rec) {
  if (rec.type !== 'user' || rec.isSidechain || rec.isMeta) return false;
  if (blocksOf(rec).some((b) => b.type === 'tool_result')) return false;
  return userTextOf(rec).length > 0;
}

function shortPath(p) {
  if (!p) return '';
  if (p.includes('/Application Support/Claude/scratch-workspaces/')) return '폴더 없음';
  const home = os.homedir();
  return p.startsWith(home) ? '~' + p.slice(home.length) : p;
}

/** 도구 호출 한 줄 요약 */
function toolSummary(name, input) {
  const i = input || {};
  const short = (s, n = 140) => {
    const one = String(s).replace(/\s+/g, ' ').trim();
    return one.length > n ? one.slice(0, n - 1) + '…' : one;
  };
  if (i.description && name === 'Bash') return `${short(i.description, 80)} — ${short(i.command, 100)}`;
  if (i.command) return short(i.command);
  if (i.file_path) return shortPath(i.file_path);
  if (i.pattern) return `${i.pattern}${i.path ? ' in ' + shortPath(i.path) : ''}`;
  if (i.url) return i.url;
  if (i.query) return short(i.query);
  if (i.description) return short(i.description);
  if (i.prompt) return short(i.prompt);
  if (Array.isArray(i.questions) && i.questions[0]) return short(i.questions[0].question);
  if (i.intro) return short(i.intro);
  if (i.recap) return short(i.recap);
  return '';
}

function toolLabel(name) {
  if (name.startsWith('mcp__')) {
    const parts = name.split('__');
    return parts[parts.length - 1];
  }
  return name;
}

// ---------- 이미지 ----------
// 대화 기록 속 base64 이미지는 크니까 화면으로 바로 보내지 않고, 여기 담아 두고 forge-img:// 로 꺼내 간다
const crypto = require('crypto');
const images = new Map(); // key -> { mime, buf }
const IMAGE_LIMIT = 400;

function imageUrl(block) {
  const src = block && block.source;
  if (!src) return null;
  if (src.type === 'url' && /^https?:/.test(src.url)) return src.url;
  if (src.type !== 'base64' || !src.data) return null;
  const key = crypto.createHash('sha1').update(src.data.slice(0, 4096)).update(String(src.data.length)).digest('hex').slice(0, 20);
  if (!images.has(key)) {
    images.set(key, { mime: src.media_type || 'image/png', buf: Buffer.from(src.data, 'base64') });
    if (images.size > IMAGE_LIMIT) images.delete(images.keys().next().value);
  }
  return `forge-img://img/${key}`;
}
function getImage(key) {
  return images.get(key) || null;
}
function imagesIn(blocks) {
  const out = [];
  for (const b of blocks || []) {
    if (b && b.type === 'image') { const u = imageUrl(b); if (u) out.push(u); }
  }
  return out;
}

// ---------- 복사본(fork) 계보 ----------
// claude --resume 대상이 다른 곳(앱·다른 job)에 잡혀 있으면 새 sessionId 로 대화를 복사해 이어 간다.
// 새 기록 머리의 derived-from 줄에 계보가 남는다:
//   { via: 'fork', id: <복사해 온 세션> } — 그 세션의 복사본
//   { started: <다른 세션> }             — 그 세션 기록을 물려받음
// 이 세션 앞에 있는 조상 ID 를 오래된 순으로 돌려준다. 첫 번째가 원래 세션이다.
function lineageOf(rec, selfId) {
  const out = [];
  for (const e of (rec && Array.isArray(rec.sessions) ? rec.sessions : [])) {
    if (!e) continue;
    let a = null;
    if (e.via === 'fork' && e.id) a = e.id;
    else if (e.started && e.started !== selfId) a = e.started;
    if (a && a !== selfId && out[out.length - 1] !== a) out.push(a);
  }
  return out;
}

// ---------- 세션 요약 ----------

const EDIT_FORK = 'forge-edit-fork'; // forkTranscript 가 남기는 표시 줄 { type, root: <갈라진 세션 ID>, from: <원래 세션 ID> }

const cache = new Map(); // file -> { size, mtimeMs, summary }

function summarize(file, size) {
  const head = readRecords(file, size, { fromStart: true, maxBytes: HEAD_BYTES });
  const tail = size > HEAD_BYTES ? readRecords(file, size, { maxBytes: TAIL_BYTES }) : head;

  const s = {
    id: path.basename(file, '.jsonl'),
    file,
    cwd: null,
    branch: null,
    title: null,
    customTitle: null, // 사람이 붙인 이름(-n·/rename) — 복사본이 자동 이름을 새로 받아도 이것을 지킨다
    firstPrompt: null,
    lastPrompt: null,
    lastText: null,
    lastAt: null,
    startedAt: null,
    pendingQuestion: null,
    pendingOptions: null, // AskUserQuestion 의 [{ question, options: [label] }] — 상세 화면에서 바로 고른다
    queued: [],
    turnEnded: false,
    userTurns: 0,
    lineage: [],
    permissionMode: null, // 대화 기록에 남은 마지막 권한 모드
    activityAt: null, // 마지막 실제 대화(사용자·Claude 줄) 시각 — 닫은 세션을 다시 보일지 가른다
  };

  let derived = null;
  let editRoot = null; // Forge 가 「수정해서 보내기」로 갈라 만든 세션이면 그 갈래의 첫 ID
  for (const r of head) {
    if (r.type === 'derived-from') derived = r; // 누적 기록이라 마지막 것이 온전하다
    if (r.type === EDIT_FORK && r.root) editRoot = r.root;
    if (r.permissionMode && !r.isSidechain) s.permissionMode = r.permissionMode;
    if (!s.startedAt && r.timestamp) s.startedAt = Date.parse(r.timestamp);
    if (!s.cwd && r.cwd) s.cwd = r.cwd;
    if (!s.firstPrompt && isRealUserTurn(r)) s.firstPrompt = userTextOf(r);
  }
  // 고쳐서 갈라진 세션은 원래 세션의 계보(derived-from)를 그대로 물려받는다. 그대로 두면 원래 세션 줄에 묶여
  // 원래 대화가 목록에서 사라지므로, 갈라진 지점(editRoot)을 새 뿌리로 본다. 그 갈래의 복사본도 같은 줄을 물려받아 함께 묶인다
  s.lineage = editRoot ? (editRoot === s.id ? [] : [editRoot]) : lineageOf(derived, s.id);

  const openTools = new Map();
  for (const r of tail) {
    if (r.type === 'custom-title' && r.customTitle) { s.title = r.customTitle; s.customTitle = r.customTitle; }
    else if (r.type === 'agent-name' && r.agentName && !s.title) s.title = r.agentName;
    if (r.isSidechain) continue;
    if (r.permissionMode) s.permissionMode = r.permissionMode;
    const queued = queuedPromptOf(r);
    if (queued) { s.lastPrompt = queued; s.userTurns++; }
    if (r.timestamp) s.lastAt = Date.parse(r.timestamp);
    if (r.timestamp && (r.type === 'user' || r.type === 'assistant' || queued)) s.activityAt = Date.parse(r.timestamp);
    if (r.cwd) s.cwd = r.cwd;
    if (r.gitBranch && r.gitBranch !== 'HEAD') s.branch = r.gitBranch;
    if (r.type === 'user') {
      for (const b of blocksOf(r)) if (b.type === 'tool_result') openTools.delete(b.tool_use_id);
      if (isRealUserTurn(r)) {
        s.lastPrompt = userTextOf(r);
        s.userTurns++;
        s.turnEnded = false;
      }
    } else if (r.type === 'assistant') {
      const blocks = blocksOf(r);
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (text) s.lastText = text;
      for (const b of blocks) if (b.type === 'tool_use') openTools.set(b.id, b);
      const stop = r.message && r.message.stop_reason;
      s.turnEnded = stop === 'end_turn' && !blocks.some((b) => b.type === 'tool_use');
    }
  }
  s.queued = pendingQueue(tail).map((q) => q.text);
  for (const t of openTools.values()) {
    if (t.name === 'AskUserQuestion' && t.input && Array.isArray(t.input.questions)) {
      s.pendingQuestion = t.input.questions.map((q) => q.question).join(' / ');
      s.pendingOptions = t.input.questions.map((q) => ({
        question: q.question,
        multi: !!q.multiSelect,
        options: (q.options || []).map((o) => (o && typeof o === 'object' ? o.label : String(o))).filter(Boolean),
      }));
    }
  }
  if (!s.title) s.title = (s.firstPrompt || s.lastPrompt || '(제목 없음)').split('\n')[0].slice(0, 80);
  return s;
}

function summaryOf(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.summary;
  const summary = summarize(file, st.size);
  summary.mtimeMs = st.mtimeMs;
  if (!summary.lastAt) summary.lastAt = st.mtimeMs;
  if (!summary.activityAt) summary.activityAt = summary.lastAt;
  cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, summary });
  return summary;
}

// ---------- 지금 떠 있는 세션 ----------

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readLive() {
  const live = new Map();
  let names = [];
  try { names = fs.readdirSync(LIVE_DIR); } catch { return live; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(LIVE_DIR, n), 'utf8'));
      if (!d.sessionId || !pidAlive(d.pid)) continue;
      live.set(d.sessionId, d);
    } catch { /* 쓰는 중 */ }
  }
  return live;
}

// ---------- 닫은(숨긴) 세션 ----------
// '닫기' 는 목록에서만 숨긴다. 대화 기록은 그대로 두고, 닫은 뒤 새 활동이 생기면 다시 보인다.
// 저장: <데이터 폴더>/hidden-sessions.json  { hidden: { <id>: { at, activityAt } } }
//   at         닫은 시각
//   activityAt 닫을 때 세션의 마지막 활동 시각 — 이보다 새 활동이 있으면 다시 보인다

/** 데이터 폴더는 teams.js 의 것을 그대로 쓴다 (FORGE_DATA_DIR 등 규칙을 한 곳에서) */
function hiddenFile() {
  return path.join(require('./teams').DATA, 'hidden-sessions.json');
}
const HIDDEN_KEEP_MS = 30 * 24 * 3600 * 1000;
let hiddenCache = { mtimeMs: -1, file: null, data: { hidden: {} } };

function readHidden() {
  const file = hiddenFile();
  let st = null;
  try { st = fs.statSync(file); } catch { return { hidden: {} }; }
  if (hiddenCache.file === file && hiddenCache.mtimeMs === st.mtimeMs) return hiddenCache.data;
  let data = { hidden: {} };
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d && d.hidden && typeof d.hidden === 'object') data = { hidden: d.hidden };
  } catch { /* 깨진 파일이면 빈 목록 */ }
  hiddenCache = { mtimeMs: st.mtimeMs, file, data };
  return data;
}

function writeHidden(data) {
  const file = hiddenFile();
  const now = Date.now();
  for (const [id, h] of Object.entries(data.hidden)) if (!h || now - (h.at || 0) > HIDDEN_KEEP_MS) delete data.hidden[id];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
  hiddenCache = { mtimeMs: -1, file: null, data: { hidden: {} } };
}

/** 세션 요약을 찾아 닫을 때 기준이 될 활동 시각을 정한다 */
function activityOf(id) {
  const f = transcriptFile(id);
  const s = f ? summaryOf(f) : null;
  return s ? s.activityAt || s.lastAt || Date.now() : Date.now();
}

/** ids 를 닫는다. activity: { id: 활동 시각 } 을 주면 그 값을 쓴다 (목록에서 이미 아는 값) */
function hideSessions(ids, activity = {}) {
  const data = readHidden();
  const next = { hidden: { ...data.hidden } };
  const now = Date.now();
  for (const id of ids || []) {
    if (typeof id !== 'string' || !id) continue;
    next.hidden[id] = { at: now, activityAt: activity[id] || activityOf(id) };
  }
  writeHidden(next);
  return Object.keys(next.hidden).length;
}

function unhideSessions(ids) {
  const data = readHidden();
  const next = { hidden: { ...data.hidden } };
  for (const id of ids || []) delete next.hidden[id];
  writeHidden(next);
}

/** 닫혀 있는지 — 닫은 뒤 새 활동이 있으면 false */
function isHidden(s, data = readHidden()) {
  const h = data.hidden[s.id];
  if (!h) return false;
  return (s.activityAt || s.lastAt || 0) <= (h.activityAt || 0);
}

// ---------- 목록 ----------

function findTranscripts(maxAgeMs) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR); } catch { return out; }
  const since = Date.now() - maxAgeMs;
  for (const d of dirs) {
    const dir = path.join(PROJECTS_DIR, d);
    let files = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const file = path.join(dir, f);
      try {
        const st = fs.statSync(file);
        if (st.isFile() && st.mtimeMs >= since) out.push(file);
      } catch { /* 지워짐 */ }
    }
  }
  return out;
}

/**
 * 상태
 *  needsInput — 질문/허락을 기다림
 *  working    — 작업 중
 *  idle       — 떠 있고 다음 지시를 기다림
 *  ended      — 프로세스가 없음(기록만 남음)
 */
function statusFor(s, live) {
  if (!live) return 'ended';
  if (live.waitingFor || s.pendingQuestion) return 'needsInput';
  if (live.status === 'busy') return 'working';
  return 'idle';
}

const resolved = new Map(); // 목록에 나온 세션 ID(원래·복사본 모두) -> 지금 쓰는 기록 파일

function listSessions({ days = 7 } = {}) {
  const live = readLive();
  const files = findTranscripts(days * 24 * 3600 * 1000);
  const byId = new Map();
  for (const f of files) {
    const s = summaryOf(f);
    if (!s || (!s.firstPrompt && !s.lastText)) continue;
    const prev = byId.get(s.id);
    if (!prev || (s.lastAt || 0) > (prev.lastAt || 0)) byId.set(s.id, s);
  }
  // 같은 대화의 복사본은 원래 세션 하나로 묶는다. 목록 ID 는 원래 세션 ID 로 고정하고(팀·이름·선택이 유지되게),
  // 내용·상태·이어 보낼 곳(resumeId)은 지금 쓰이는 복사본을 따른다.
  const groups = new Map();
  const hidden = readHidden();
  let reopened = false;
  for (const s of byId.values()) {
    const root = s.lineage[0] || s.id;
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(s);
  }
  const out = [];
  resolved.clear();
  for (const [root, members] of groups) {
    members.sort((a, b) => (live.has(b.id) ? 1 : 0) - (live.has(a.id) ? 1 : 0) || (b.lastAt || 0) - (a.lastAt || 0));
    const s = members[0];
    const copies = [...new Set([root, ...members.map((m) => m.id)])];
    for (const id of copies) resolved.set(id, s.file);
    const l = live.get(s.id) || null;
    const origin = members.find((m) => m.id === root);
    // 닫기는 목록 ID(원래 세션 ID) 기준. 활동 시각은 복사본 가운데 가장 최근 것
    const activityAt = members.reduce((t, m) => Math.max(t, m.activityAt || m.lastAt || 0), 0) || null;
    const h = isHidden({ id: root, activityAt }, hidden);
    if (!h && hidden.hidden[root]) reopened = true;
    out.push({
      ...s,
      id: root,
      resumeId: s.id,
      copies,
      startedAt: members.reduce((t, m) => (m.startedAt && (!t || m.startedAt < t) ? m.startedAt : t), null),
      firstPrompt: (origin && origin.firstPrompt) || s.firstPrompt,
      // 이름: 사람이 붙인 이름 > 원래 세션의 이름 > 지금 프로세스 이름. 이어 보낼 때 생긴 복사본은 자동 이름을 새로 받는데,
      // 그걸 따르면 보낼 때마다 제목이 바뀌어 다른 세션처럼 보인다
      title: s.customTitle || (origin && origin !== s && ((live.get(root) && live.get(root).name) || origin.title)) || (l && l.name) || s.title,
      cwd: (l && l.cwd) || s.cwd,
      cwdShort: shortPath((l && l.cwd) || s.cwd),
      pid: l ? l.pid : null,
      entrypoint: l ? l.entrypoint : null,
      waitingFor: l ? l.waitingFor || null : null,
      status: statusFor(s, l),
      statusAt: l && l.statusUpdatedAt ? l.statusUpdatedAt : s.lastAt,
      activityAt,
      hidden: h,
    });
  }
  // 새 활동으로 다시 보이게 된 세션은 숨김 목록에서도 지운다 (다음에 같은 시각으로 다시 숨지 않게)
  if (reopened) {
    try {
      const next = { hidden: { ...hidden.hidden } };
      for (const s of out) if (!s.hidden && next.hidden[s.id]) delete next.hidden[s.id];
      writeHidden(next);
    } catch { /* 쓰기 실패해도 목록은 보인다 */ }
  }
  const rank = { needsInput: 0, working: 1, idle: 2, ended: 3 };
  out.sort((a, b) => rank[a.status] - rank[b.status] || (b.lastAt || 0) - (a.lastAt || 0));
  return out;
}

// ---------- 타임라인 ----------

/** 세션 ID 로 대화 기록 파일을 찾는다 (목록에서 찾아 둔 복사본 우선, 없으면 오래된 것까지) */
function transcriptFile(id) {
  const known = resolved.get(id);
  if (known && fs.existsSync(known)) return known;
  const files = findTranscripts(3650 * 24 * 3600 * 1000).filter((f) => path.basename(f, '.jsonl') === id);
  return files[0] || null;
}

/** 묶인 복사본까지 모든 기록 파일 — 지울 때 하나라도 남으면 그 복사본이 목록에 다시 나타난다 */
function transcriptFilesOf(ids, near) {
  const want = new Set((ids || []).filter(Boolean));
  const out = new Set();
  // 복사본은 보통 같은 폴더(같은 작업 폴더)에 있다
  if (near) for (const id of want) { const f = path.join(path.dirname(near), `${id}.jsonl`); if (fs.existsSync(f)) out.add(f); }
  const found = new Set([...out].map((f) => path.basename(f, '.jsonl')));
  if ([...want].some((id) => !found.has(id))) {
    for (const f of findTranscripts(3650 * 24 * 3600 * 1000)) if (want.has(path.basename(f, '.jsonl'))) out.add(f);
  }
  return [...out];
}

function timeline(id, { limit = 400 } = {}) {
  const file = transcriptFile(id);
  if (!file) return { events: [], truncated: false };
  const size = fs.statSync(file).size;
  const recs = readRecords(file, size, { maxBytes: TIMELINE_BYTES });
  const events = [];
  const toolIndex = new Map();
  for (const r of recs) {
    if (r.isSidechain) continue;
    const at = r.timestamp ? Date.parse(r.timestamp) : null;
    const queued = queuedPromptOf(r);
    if (queued) { events.push({ kind: 'user', text: queued, at, midTurn: true }); continue; }
    if (r.type === 'user') {
      for (const b of blocksOf(r)) {
        if (b.type === 'tool_result') {
          const idx = toolIndex.get(b.tool_use_id);
          if (idx != null) events[idx].done = true;
          if (idx != null && Array.isArray(b.content)) {
            const imgs = imagesIn(b.content);
            if (imgs.length) events[idx].images = (events[idx].images || []).concat(imgs);
          }
          if (b.is_error) {
            const c = Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('\n') : String(b.content || '');
            if (idx != null) events[idx].error = c.slice(0, 600);
          }
        }
      }
      const userImgs = blocksOf(r).some((b) => b.type === 'tool_result') ? [] : imagesIn(blocksOf(r));
      // uuid 가 있는 사용자 말만 수정·되돌리기 기준점이 된다
      if (isRealUserTurn(r) || (!r.isMeta && userImgs.length)) events.push({ kind: 'user', text: userTextOf(r), images: userImgs, at, uuid: r.uuid || null });
    } else if (r.type === 'assistant') {
      for (const b of blocksOf(r)) {
        if (b.type === 'text' && b.text.trim()) events.push({ kind: 'assistant', text: b.text.trim(), at });
        else if (b.type === 'tool_use') {
          toolIndex.set(b.id, events.length);
          events.push({ kind: 'tool', name: toolLabel(b.name), text: toolSummary(b.name, b.input), at, done: false });
        }
      }
    }
  }
  for (const q of pendingQueue(recs)) events.push({ kind: 'user', text: q.text, at: q.at, pending: true });
  const truncated = events.length > limit || size > TIMELINE_BYTES;
  return { events: events.slice(-limit), truncated };
}

// ---------- 수정·되돌리기 (Claude Code 의 rewind/fork 처럼) ----------
//
// 대화 기록은 일어난 순서대로 한 줄씩 덧붙는다. 그래서 「이 사용자 말 바로 앞까지」의 줄들은
// 그 말을 보내기 직전의 세션 상태 그대로다.
//  - 갈라서 다시 보내기: 그 앞까지를 새 세션 ID 로 복사(forkTranscript) → claude --bg --resume <새 ID> -- <고친 말>
//    claude 의 --fork-session --resume-session-at 은 -p 에서만 먹고 --bg 에서는 무시돼(기록 전체가 복사됨)
//    CLI 포크와 같은 방식(줄을 그대로 두고 sessionId 만 바꿈)으로 직접 만든다.
//  - 여기부터 지우기: 같은 파일을 그 앞까지로 줄인다(truncateTranscript). 원본은 호출하는 쪽이 휴지통에 넣어 둔다.

/** 수정·되돌리기 기준이 될 수 있는 줄 — 사람이 보낸 말(글이나 그림) */
function isEditableTurn(r) {
  if (r.type !== 'user' || r.isSidechain || r.isMeta) return false;
  const blocks = blocksOf(r);
  if (blocks.some((b) => b.type === 'tool_result')) return false;
  return userTextOf(r).length > 0 || blocks.some((b) => b.type === 'image');
}

function readLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
}
function parseLine(line) {
  try { return JSON.parse(line); } catch { return null; }
}

/**
 * uuid 인 사용자 말이 시작되는 줄 번호. 그 말의 대기열 기록(queue-operation)도 함께 잘라낸다.
 * 없거나 사용자 말이 아니면 -1
 */
function cutIndex(lines, uuid) {
  let i = -1;
  for (let k = 0; k < lines.length; k++) {
    if (!lines[k].includes(uuid)) continue;
    const r = parseLine(lines[k]);
    if (r && r.uuid === uuid) { i = isEditableTurn(r) ? k : -1; break; }
  }
  if (i < 0) return -1;
  while (i > 0) {
    const prev = parseLine(lines[i - 1]);
    if (prev && prev.type === 'queue-operation') i--;
    else break;
  }
  return i;
}

/** 잘라낸 앞부분에 대화(사용자·Claude 말)가 하나라도 있는지 */
function hasConversation(lines) {
  return lines.some((l) => { const r = parseLine(l); return r && (r.type === 'assistant' || isRealUserTurn(r)); });
}

/**
 * file 의 uuid 사용자 말 앞까지를 newId 세션으로 복사한다.
 * 반환: { ok, file, empty } — empty 면 앞부분에 대화가 없다(첫 말을 고친 경우, 새 작업으로 시작하면 된다)
 */
function forkTranscript(file, uuid, newId, { title } = {}) {
  const lines = readLines(file);
  const cut = cutIndex(lines, uuid);
  if (cut < 0) return { ok: false, message: '그 메시지를 대화 기록에서 찾지 못했어요' };
  const head = lines.slice(0, cut);
  if (!hasConversation(head)) return { ok: true, empty: true };
  const out = head.map((l) => {
    const r = parseLine(l);
    if (!r) return null;
    if (r.sessionId) r.sessionId = newId;
    return JSON.stringify(r);
  }).filter(Boolean);
  if (title) out.push(JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: newId }));
  // 머리(HEAD_BYTES) 안에서 읽히도록 맨 앞에 둔다
  out.unshift(JSON.stringify({ type: EDIT_FORK, root: newId, from: path.basename(file, '.jsonl'), sessionId: newId }));
  const dest = path.join(path.dirname(file), `${newId}.jsonl`);
  if (fs.existsSync(dest)) return { ok: false, message: '같은 ID 의 세션이 이미 있어요' };
  fs.writeFileSync(dest, out.join('\n') + '\n', { mode: 0o600 });
  return { ok: true, file: dest, kept: out.length };
}

/** file 을 uuid 사용자 말 앞까지로 줄인다 (그 말과 그 뒤가 모두 사라진다) */
function truncateTranscript(file, uuid) {
  const lines = readLines(file);
  const cut = cutIndex(lines, uuid);
  if (cut < 0) return { ok: false, message: '그 메시지를 대화 기록에서 찾지 못했어요' };
  const head = lines.slice(0, cut);
  const removedTurns = lines.slice(cut).filter((l) => { const r = parseLine(l); return r && isRealUserTurn(r); }).length;
  const tmp = `${file}.forge-tmp`;
  fs.writeFileSync(tmp, head.length ? head.join('\n') + '\n' : '', { mode: 0o600 });
  fs.renameSync(tmp, file);
  cache.delete(file);
  return { ok: true, kept: head.length, removed: lines.length - head.length, removedTurns, empty: !hasConversation(head) };
}

/** 한 줄로 묶인 세션(원래 + 복사본) ID 들의 기록 파일 — 지우기·되돌리기는 이 파일들 모두에 해야 다시 나타나지 않는다 */
function groupFiles(ids) {
  const want = new Set((ids || []).filter(Boolean));
  if (!want.size) return [];
  return findTranscripts(3650 * 24 * 3600 * 1000).filter((f) => want.has(path.basename(f, '.jsonl')));
}
/** 그 파일에 uuid 인 사용자 말이 있는지 (복사본은 앞 기록을 그대로 담고 있어 같은 uuid 가 여러 파일에 있다) */
function hasTurn(file, uuid) {
  try { return cutIndex(readLines(file), uuid) >= 0; } catch { return false; }
}

module.exports = {
  groupFiles, hasTurn,
  lineageOf, getImage, listSessions, timeline, cleanUserText, toolSummary, queuedPromptOf, pendingQueue, CLAUDE_DIR,
  transcriptFile, transcriptFilesOf, cutIndex, readLive, forkTranscript, truncateTranscript,
  hideSessions, unhideSessions, readHidden, hiddenFile,
};
