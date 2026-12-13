// 토큰 사용량 — 대화 기록(.jsonl)의 assistant 줄에 남은 message.usage 를 센다. Electron 없이도 돈다.
//
// - 같은 message.id 가 여러 줄(내용 블록마다)로 나뉘어 기록되므로 id 하나당 한 번만 센다(마지막 줄의 값).
// - 파일 크기·수정 시각이 같으면 다시 읽지 않고, 커졌으면 읽은 곳 뒤부터 이어 읽는다.
// - 금액은 계산하지 않는다. 요금제·가격 기준이 사람마다 달라 근거 없는 숫자가 되기 때문이다.
const fs = require('fs');
const path = require('path');
const os = require('os');

const KEYS = ['input', 'output', 'cacheWrite', 'cacheRead'];
const CHUNK = 4 * 1024 * 1024;

function projectsDir() {
  return path.join(process.env.FORGE_CLAUDE_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

const zero = () => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, messages: 0 });
function add(a, b) {
  for (const k of KEYS) a[k] += b[k] || 0;
  a.messages += b.messages == null ? 1 : b.messages;
  return a;
}
/** 화면에서 「총」으로 보여 줄 값 — 네 가지를 모두 더한 토큰 수 */
function totalOf(u) {
  return KEYS.reduce((n, k) => n + (u[k] || 0), 0);
}

/** message.usage → 우리 모양. 숫자가 아니면 0 */
function pickUsage(u) {
  const n = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
  return {
    input: n(u.input_tokens),
    output: n(u.output_tokens),
    cacheWrite: n(u.cache_creation_input_tokens),
    cacheRead: n(u.cache_read_input_tokens),
  };
}

function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------- 파일 하나 ----------

// file -> { size, mtimeMs, offset, rest, msgs: Map<id, {model, at, u}>, agg }
const files = new Map();
const stats = { reads: 0, bytes: 0 }; // selftest 가 「다시 읽지 않았는지」를 본다

/** 한 줄을 읽어 msgs 에 반영 */
function takeLine(st, line) {
  if (!line || line[0] !== '{' || line.indexOf('"usage"') < 0) return;
  let r;
  try { r = JSON.parse(line); } catch { return; }
  if (r.type !== 'assistant' || !r.message || !r.message.usage) return;
  const m = r.message;
  const model = m.model || 'unknown';
  if (model === '<synthetic>') return; // Claude Code 가 지어낸 줄 — API 호출이 아니다
  const id = m.id || r.requestId || r.uuid;
  if (!id) return;
  const prev = st.msgs.get(id);
  const at = (prev && prev.at) || (r.timestamp ? Date.parse(r.timestamp) : st.mtimeMs);
  st.msgs.set(id, { model, at, u: pickUsage(m.usage) });
}

function readFrom(file, st, size) {
  const fd = fs.openSync(file, 'r');
  try {
    let pos = st.offset;
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, pos);
      if (n <= 0) break;
      pos += n;
      stats.bytes += n;
      // 줄 경계에서 자르고, 남은 조각은 다음에 이어 붙인다 (UTF-8 가 중간에 잘리지 않게 바이트로 들고 있는다)
      const all = st.rest.length ? Buffer.concat([st.rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      const nl = all.lastIndexOf(0x0a);
      if (nl < 0) { st.rest = Buffer.from(all); continue; }
      for (const line of all.subarray(0, nl).toString('utf8').split('\n')) takeLine(st, line);
      st.rest = Buffer.from(all.subarray(nl + 1));
    }
    st.offset = pos;
  } finally {
    fs.closeSync(fd);
  }
}

/** 파일의 메시지별 사용량. 바뀌지 않았으면 그대로, 커졌으면 이어 읽기 */
function scanFile(file) {
  let s;
  try { s = fs.statSync(file); } catch { files.delete(file); return null; }
  let st = files.get(file);
  if (st && st.size === s.size && st.mtimeMs === s.mtimeMs) return st;
  if (!st || s.size < st.offset) st = { offset: 0, rest: Buffer.alloc(0), msgs: new Map() }; // 새 파일이거나 줄었다 → 처음부터
  st.size = s.size;
  st.mtimeMs = s.mtimeMs;
  stats.reads++;
  readFrom(file, st, s.size);
  // 마지막 줄이 개행 없이 끝났어도 완성된 JSON 이면 센다. 조각은 그대로 들고 있다가
  // 다음에 이어 읽을 때 다시 파싱되는데, 같은 id 라 덮어쓰기만 하므로 두 번 세지 않는다.
  if (st.rest.length) takeLine(st, st.rest.toString('utf8'));
  st.agg = null;
  files.set(file, st);
  return st;
}

// ---------- 세션 ----------

/** 세션 하나의 파일들: 본 기록 + (있으면) <id>/subagents/*.jsonl */
function sessionFiles(mainFile) {
  const out = [mainFile];
  const sub = path.join(path.dirname(mainFile), path.basename(mainFile, '.jsonl'), 'subagents');
  try {
    for (const f of fs.readdirSync(sub)) if (f.endsWith('.jsonl')) out.push(path.join(sub, f));
  } catch { /* 없음 */ }
  return out;
}

/** 세션 하나의 합계 · 모델별 · 날짜별 */
function sessionUsage(mainFile) {
  const total = zero();
  const byModel = {};
  const byDay = {}; // 날짜 -> 모델 -> 합계
  let firstAt = null;
  let lastAt = null;
  let subagents = 0;
  for (const f of sessionFiles(mainFile)) {
    const st = scanFile(f);
    if (!st) continue;
    if (f !== mainFile && st.msgs.size) subagents++;
    for (const m of st.msgs.values()) {
      const one = { ...m.u, messages: 1 };
      add(total, one);
      add((byModel[m.model] = byModel[m.model] || zero()), one);
      const d = dayKey(m.at);
      byDay[d] = byDay[d] || {};
      add((byDay[d][m.model] = byDay[d][m.model] || zero()), one);
      if (firstAt == null || m.at < firstAt) firstAt = m.at;
      if (lastAt == null || m.at > lastAt) lastAt = m.at;
    }
  }
  return { total, byModel, byDay, firstAt, lastAt, subagents };
}

// ---------- 전체 ----------

function findMainFiles(dir, sinceMs) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(dir); } catch { return out; }
  for (const d of dirs) {
    const p = path.join(dir, d);
    let names = [];
    try { names = fs.readdirSync(p); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const f = path.join(p, n);
      try {
        const st = fs.statSync(f);
        if (st.isFile() && st.mtimeMs >= sinceMs) out.push(f);
      } catch { /* 지워짐 */ }
    }
  }
  return out;
}

/**
 * 오늘·최근 N일 합계, 모델별, 세션 순위(많이 쓴 순).
 * 세션별 결과(sessions[id])도 같이 돌려줘 목록에 붙일 수 있게 한다.
 */
function overview({ days = 7, now = Date.now(), dir = projectsDir(), top = 10 } = {}) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const todayKey = dayKey(now);
  const weekStart = start.getTime() - (days - 1) * 86400000;
  const weekKeys = new Set();
  for (let i = 0; i < days; i++) weekKeys.add(dayKey(start.getTime() - i * 86400000 + 12 * 3600000));

  const today = zero();
  const week = zero();
  const byModel = {}; // 최근 N일
  const todayByModel = {};
  const daily = {}; // 날짜 -> 합계
  for (const k of weekKeys) daily[k] = zero();
  const sessions = {};
  const ranking = [];
  // 파일 수정 시각이 기간보다 이르면 그 안에 든 메시지도 기간 밖이다
  for (const f of findMainFiles(dir, weekStart)) {
    const id = path.basename(f, '.jsonl');
    const u = sessionUsage(f);
    const prev = sessions[id];
    if (prev && totalOf(prev.total) >= totalOf(u.total)) continue; // 같은 id 가 두 폴더에 있으면 큰 쪽
    sessions[id] = u;
  }
  for (const [id, u] of Object.entries(sessions)) {
    const inWeek = zero();
    for (const [d, models] of Object.entries(u.byDay)) {
      if (!weekKeys.has(d)) continue;
      for (const [model, v] of Object.entries(models)) {
        add(week, v);
        add(inWeek, v);
        add(daily[d], v);
        add((byModel[model] = byModel[model] || zero()), v);
        if (d === todayKey) {
          add(today, v);
          add((todayByModel[model] = todayByModel[model] || zero()), v);
        }
      }
    }
    if (inWeek.messages) ranking.push({ id, week: inWeek, total: u.total, lastAt: u.lastAt });
  }
  ranking.sort((a, b) => totalOf(b.week) - totalOf(a.week));
  return { days, today, week, byModel, todayByModel, daily, ranking: ranking.slice(0, top), sessions, at: now };
}

/** 목록 카드·상세 머리에 붙일 작은 모양 (byDay 는 빼서 IPC 를 가볍게) */
function compact(u) {
  if (!u) return null;
  return { total: u.total, byModel: u.byModel, subagents: u.subagents };
}

module.exports = { scanFile, sessionUsage, overview, compact, totalOf, dayKey, stats, _files: files };
