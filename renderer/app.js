/* global renderMarkdown */
const api = window.forge;

const STATUS = {
  needsInput: { label: '입력 필요', cls: 'needs' },
  working: { label: '작업 중', cls: 'working' },
  idle: { label: '대기', cls: 'idle' },
  ended: { label: '종료됨', cls: 'ended' },
};
const FILTERS = [
  ['all', '전체'],
  ['needsInput', '입력 필요'],
  ['working', '작업 중'],
  ['idle', '대기'],
  ['ended', '종료됨'],
];

// 권한 모드 — claude --permission-mode 에 넘기는 값. default 는 플래그 없이(claude 설정의 기본 모드를 따름)
const MODES = [
  ['bypassPermissions', '모두 허용 (bypass)', '확인 없이 모든 도구를 바로 써요. 가장 빠르지만 되돌리기 어려운 일도 묻지 않아요.'],
  ['auto', 'auto (알아서 판단)', '위험해 보이는 일만 물어보고 나머지는 알아서 해요.'],
  ['acceptEdits', '파일 수정만 자동 허용', '파일 고치기는 바로 하고, 명령 실행 같은 건 물어봐요.'],
  ['plan', '계획만 세우기', '코드를 고치지 않고 읽고 계획만 세워요.'],
  ['default', 'claude 설정 따르기 (default)', '플래그 없이 띄워 claude 설정(~/.claude/settings.json)의 기본 모드를 따라요. 그 설정이 없으면 도구를 쓸 때마다 물어봐요.'],
];
const modeLabel = (m) => (MODES.find(([v]) => v === m) || [m, m || '알 수 없음'])[1];
function modeOptions(selected) {
  return MODES.map(([v, l]) => `<option value="${v}" ${selected === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
}

const state = {
  sessions: [],
  filter: 'all',
  query: '',
  selected: null,
  lastTimelineKey: null,
  openGroups: new Set(),
  group: 'status',
  workspace: null,
  collapsed: {},
  teams: [],
  presets: {},
  usage: null, // 개요의 사용량 (main 의 usage:overview)
  limits: null, // 요금제 한도 5시간·주간 (main 의 limits:get)
  usageOpen: false, // 상세 머리의 사용량 펼침
  editing: null, // 고치고 있는 사용자 말의 uuid — 그동안 타임라인을 다시 그리지 않는다
  pendingSelect: null, // 갈라서 보낸 뒤 목록에 나타나면 열 세션 ID
  settings: { permissionMode: 'bypassPermissions', sessionModes: {} },
  oldOpen: false, // 목록 아래 '지난 세션' 펼침
  stick: true, // 타임라인 맨 아래를 따라가는 중인지
  menu: null, // 펼친 ⋯ 메뉴 ('head' | 'view')
  showHidden: false, // 닫은 세션 보기
  outbox: [], // 보냈지만 아직 대화 기록에 안 들어온 말 { sid, text, at } — 보내자마자 타임라인에 보인다
};
// 핫 리로드로 화면을 새로 읽어도 보던 곳을 유지한다
const KEEP = ['selected', 'filter', 'group', 'query', 'workspace', 'oldOpen'];
function saveView() {
  try { sessionStorage.setItem('forge-view', JSON.stringify(Object.fromEntries(KEEP.map((k) => [k, state[k]])))); } catch { /* */ }
}
function restoreView() {
  try { Object.assign(state, JSON.parse(sessionStorage.getItem('forge-view') || '{}')); } catch { /* */ }
}
restoreView();
setInterval(saveView, 1000);
window.addEventListener('beforeunload', saveView);

const teamOf = (s) => (s.member ? state.teams.find((t) => t.id === s.member.teamId) || null : null);
const roleOf = (s) => { const t = teamOf(s); return t && s.member ? t.roles.find((r) => r.id === s.member.roleId) || null : null; };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// 아이콘 — 16px 격자, 1.5 선 굵기로 한 벌을 맞춘다
const svg = (d) => `<svg class="i" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  chev: svg('<path d="m6 3.5 4.5 4.5L6 12.5"/>'),
  back: svg('<path d="M10 3.5 5.5 8l4.5 4.5"/>'),
  pencil: svg('<path d="M10.5 3.2a1.4 1.4 0 0 1 2 0l.3.3a1.4 1.4 0 0 1 0 2L6 12.3 3 13l.7-3z"/>'),
  ask: svg('<circle cx="8" cy="8" r="5.75"/><path d="M6.3 6.4a1.75 1.75 0 0 1 3.4.6c0 1.2-1.7 1.4-1.7 2.4"/><circle cx="8" cy="11.4" r=".5" fill="currentColor" stroke="none"/>'),
  more: svg('<circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none"/>'),
  sliders: svg('<path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"/><circle cx="10" cy="4.5" r="1.5"/><circle cx="6" cy="11.5" r="1.5"/>'),
  image: svg('<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><circle cx="6" cy="6.5" r="1"/><path d="m13.5 10.5-3-3-6.5 5.5"/>'),
};

function ago(ms) {
  if (!ms) return '';
  const d = (Date.now() - ms) / 1000;
  if (d < 45) return '방금';
  if (d < 3600) return `${Math.round(d / 60)}분 전`;
  if (d < 86400) return `${Math.round(d / 3600)}시간 전`;
  return `${Math.round(d / 86400)}일 전`;
}
function clock(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
}
/** 목록에 보일 폴더 이름 — Claude 앱 임시 폴더('폴더 없음')는 보이지 않는다 */
const folderOf = (s) => (s && s.cwdShort && s.cwdShort !== '폴더 없음' ? s.cwdShort : '');
function oneLine(s, n = 120) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// ---------- 목록 ----------

/** 닫지 않은 세션 — 개요·필터 숫자·목록의 기본 */
const shown = () => state.sessions.filter((s) => !s.hidden);
const hiddenList = () => state.sessions.filter((s) => s.hidden);
/** 기본 목록에 펼쳐 둘 만큼 최근인지 — 그보다 오래 쉬는 세션은 '지난 세션' 으로 접는다 */
const RECENT_MS = 3 * 3600 * 1000;
const isRecent = (s) => s.status === 'working' || s.status === 'needsInput' || Date.now() - (s.lastAt || 0) < RECENT_MS;
/** 팀장 세션은 '모두 닫기' 에서 빼 둔다 */
const isLead = (s) => { const t = teamOf(s); return !!(t && s.member && s.member.roleId === t.leadRoleId); };
/** '끝난 세션 모두 닫기' 대상: 종료됐거나 일을 마치고 대기 중인 세션 */
const closable = () => shown().filter((s) => (s.status === 'ended' || s.status === 'idle') && !isLead(s));

function visible() {
  const q = state.query.trim().toLowerCase();
  return (state.showHidden ? hiddenList() : shown()).filter((s) => {
    if (state.filter !== 'all' && s.status !== state.filter) return false;
    if (!q) return true;
    return [s.title, s.cwdShort, s.branch, s.firstPrompt, s.lastPrompt, s.lastText].some((v) => (v || '').toLowerCase().includes(q));
  });
}

/** 사이드바 보기 메뉴 — 묶는 방법, 상태 필터, 정리 동작을 한곳에. 목록 위에는 켜 둔 필터만 알약으로 보인다 */
function renderFilters() {
  const base = shown();
  const c = { all: base.length };
  for (const s of base) c[s.status] = (c[s.status] || 0) + 1;
  const n = closable().length;
  const h = hiddenList().length;
  const check = (on) => `<span class="ck">${on ? '✓' : ''}</span>`;
  $('filters').innerHTML = `
    <div class="menu-sec">묶기</div>
    <button class="mi" data-group="status">${check(state.group === 'status')}상태별</button>
    <button class="mi" data-group="team">${check(state.group === 'team')}팀별</button>
    <hr>
    <div class="menu-sec">보기</div>
    ${FILTERS.map(([key, label]) => `<button class="mi ${key !== 'all' ? STATUS[key].cls : ''}" data-filter="${key}" role="menuitemradio" aria-checked="${state.filter === key && !state.showHidden}">${check(state.filter === key && !state.showHidden)}<i class="fdot"></i>${label}<b>${c[key] || 0}</b></button>`).join('')}
    <button class="mi" data-hidden-toggle>${check(state.showHidden)}닫은 세션<b>${h}</b></button>
    <hr>
    <button class="mi" data-close-ended ${n ? '' : 'disabled'} title="종료됐거나 일을 마치고 대기 중인 세션을 목록에서 숨겨요 (팀장 세션은 빼고)">끝난 세션 모두 닫기<b>${n}</b></button>`;
  $('filters').hidden = state.menu !== 'view';
  const active = state.showHidden ? `닫은 세션 ${h}개` : state.filter !== 'all' ? `${STATUS[state.filter].label}만` : '';
  $('list-tools').innerHTML = active ? `<span class="chip-filter">${esc(active)}<button data-clear-filter title="필터 풀기" aria-label="필터 풀기">✕</button></span>` : '';
  $('list-tools').hidden = !active;
  $('view-btn').classList.toggle('on', !!active || state.group === 'team');
}

function cardHtml(s) {
  const st = STATUS[s.status];
  const t = teamOf(s);
  const r = roleOf(s);
  const asking = s.status === 'needsInput' && !!s.pendingQuestion;
  const snippet = asking ? s.pendingQuestion : s.lastText || s.lastPrompt || '';
  return `<li role="option" data-id="${s.id}" class="card ${state.selected === s.id ? 'sel' : ''}" aria-selected="${state.selected === s.id}">
        <div class="row1"><span class="dot ${st.cls}" title="${st.label}"></span><span class="title" data-rename="session:${s.id}">${esc(s.title)}</span><time>${ago(s.lastAt)}</time>${
          s.hidden
            ? `<button class="row-x show" data-unhide="${s.id}" title="목록에 다시 보이기">보이기</button>`
            : s.status === 'working' ? '<span class="row-x pad" aria-hidden="true">✕</span>' : `<button class="row-x" data-close="${s.id}" title="닫기 — 목록에서 숨겨요. 대화 기록은 그대로고, 새 활동이 생기면 다시 보여요" aria-label="닫기">✕</button>`
        }</div>
        ${metaHtml(s, t, r)}
        <div class="snippet${asking ? ' q' : ''}">${esc(oneLine(snippet, 110))}</div>
      </li>`;
}

function metaHtml(s, t, r) {
  const parts = [];
  if (t) parts.push(`<span class="team-badge" style="--c:${esc(t.color)}">${esc(t.name)}${r ? ` · ${esc(r.name)}` : ''}</span>`);
  if (folderOf(s)) parts.push(esc(folderOf(s)));
  if (s.branch) parts.push(`<span class="branch">${esc(s.branch)}</span>`);
  return parts.length ? `<div class="meta">${parts.join('<span class="sep">·</span>')}</div>` : '';
}

/** 예전 목록 도구 줄 — 이제 보기 메뉴(renderFilters)가 함께 그린다 */
function renderListTools() {
  renderFilters();
}

function renderList() {
  renderListTools();
  const items = visible();
  if (state.group === 'team' && items.length) {
    const groups = [...state.teams.map((t) => ({ t, list: items.filter((s) => s.member && s.member.teamId === t.id) })), { t: null, list: items.filter((s) => !teamOf(s)) }];
    $('list').innerHTML = groups
      .filter((g) => g.list.length || g.t)
      .map((g) => {
        const key = g.t ? g.t.id : '_none';
        const closed = !!state.collapsed[key];
        const busy = g.list.filter((x) => x.status === 'working').length;
        const need = g.list.filter((x) => x.status === 'needsInput').length;
        const head = `<li class="group-head ws ${g.t && state.workspace === g.t.id && !state.selected ? 'sel' : ''}" ${g.t ? `data-workspace="${g.t.id}"` : ''}>
          <button class="fold" data-fold="${key}" aria-label="${closed ? '펼치기' : '접기'}">${ICON.chev}</button>
          ${g.t ? `<span class="swatch" style="--c:${esc(g.t.color)}"></span><span class="ws-name" data-rename="team:${g.t.id}">${esc(g.t.name)}</span>${pencil(`team:${g.t.id}`)}` : '팀 없음'}
          <span class="ws-counts">${need ? `<span class="c needs">${need}</span>` : ''}${busy ? `<span class="c working">${busy}</span>` : ''}<b>${g.list.length}</b></span></li>`;
        return head + (closed ? '' : `<li class="ws-members"><ul>${g.list.map(cardHtml).join('')}</ul></li>`);
      })
      .join('');
    return;
  }
  if (!items.length) {
    $('list').innerHTML = `<li class="empty">${emptyText()}</li>`;
    return;
  }
  // 검색·필터 중이거나 닫은 세션을 볼 때는 다 펼친다. 기본 목록만 오래 쉬는 세션을 접는다
  if (state.showHidden || state.query.trim() || state.filter !== 'all') {
    $('list').innerHTML = items.map(cardHtml).join('');
    return;
  }
  const recent = items.filter(isRecent);
  const old = items.filter((s) => !isRecent(s));
  const open = state.oldOpen || (state.selected && old.some((s) => s.id === state.selected));
  $('list').innerHTML =
    (recent.length ? recent.map(cardHtml).join('') : '<li class="empty small">지금 움직이는 세션이 없어요</li>') +
    (old.length
      ? `<li class="group-head old" data-old-toggle><button class="fold" aria-label="${open ? '접기' : '펼치기'}">${open ? '▾' : '▸'}</button>지난 세션<b>${old.length}</b></li>${open ? old.map(cardHtml).join('') : ''}`
      : '');
}

const EMPTY_BY_FILTER = { needsInput: '답을 기다리는 세션이 없어요', working: '지금 작업 중인 세션이 없어요', idle: '대기 중인 세션이 없어요', ended: '종료된 세션이 없어요' };
function emptyText() {
  if (state.showHidden) return '닫은 세션이 없어요';
  if (!state.sessions.length) return '최근 7일 동안 세션이 없어요<br><button class="link" data-new-task>새 작업 시작하기</button>';
  const reset = '<br><button class="link" data-clear-filter>전체 보기</button>';
  if (state.query.trim()) return `「${esc(oneLine(state.query, 30))}」와 맞는 세션이 없어요${reset}`;
  if (state.filter !== 'all') return `${EMPTY_BY_FILTER[state.filter]}${reset}`;
  return '보이는 세션이 없어요';
}

/** 닫기 — 되돌리기 토스트와 함께 */
async function closeSessions(ids, label) {
  if (!ids.length) return;
  for (const s of state.sessions) if (ids.includes(s.id)) s.hidden = true;
  if (state.selected && ids.includes(state.selected)) select(null);
  else { renderFilters(); renderList(); if (!state.selected && !state.workspace) renderOverview(); }
  await api.hide(ids);
  toast(label || `세션 ${ids.length}개를 닫았어요`, { actions: [{ label: '되돌리기', run: () => reopenSessions(ids, true) }] });
}
async function reopenSessions(ids, quiet) {
  for (const s of state.sessions) if (ids.includes(s.id)) s.hidden = false;
  if (state.showHidden && !hiddenList().length) state.showHidden = false;
  renderFilters();
  renderList();
  await api.unhide(ids);
  if (!quiet) toast('목록에 다시 보여요');
}

// ---------- 토큰 사용량 ----------
// 금액은 보여 주지 않는다 — 요금제·가격 기준에 따라 달라 근거 있는 숫자를 만들 수 없다

const USAGE_KEYS = [
  ['input', '입력'],
  ['output', '출력'],
  ['cacheWrite', '캐시 쓰기'],
  ['cacheRead', '캐시 읽기'],
];
const tokSum = (u) => (u ? USAGE_KEYS.reduce((n, [k]) => n + (u[k] || 0), 0) : 0);
const exact = (n) => (n || 0).toLocaleString('ko-KR');
const compactFmt = new Intl.NumberFormat('ko-KR', { notation: 'compact', maximumFractionDigits: 1 });
/** 12,345,678 → 1234.6만 — 정확한 값은 title 로 */
function tok(n) {
  return `<span class="tok" title="${exact(n)} 토큰">${n >= 10000 ? compactFmt.format(n) : exact(n)}</span>`;
}
/** claude-opus-5-5 → Opus 5.5 */
function modelName(m) {
  const x = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(m || '');
  if (!x) return m || '알 수 없음';
  return `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}${x[3] && x[3].length <= 2 ? '.' + x[3] : ''}`;
}
function modelRows(byModel) {
  return Object.entries(byModel || {}).sort((a, b) => tokSum(b[1]) - tokSum(a[1]));
}
/** 입력·출력·캐시 쓰기·캐시 읽기 한 줄 */
function usageParts(u) {
  return USAGE_KEYS.map(([k, label]) => `<span class="u-part"><i>${label}</i>${tok(u[k] || 0)}</span>`).join('');
}

function usageHeadHtml(s) {
  const u = s.usage;
  if (!u || !u.total.messages) return '<div class="usage-head muted">토큰 사용 기록 없음</div>';
  const rows = modelRows(u.byModel);
  return `<details class="usage-head" id="usage-head" ${state.usageOpen ? 'open' : ''}>
    <summary><b>토큰 ${tok(tokSum(u.total))}</b>${usageParts(u.total)}<span class="u-models">${rows.map(([m]) => esc(modelName(m))).join(' · ')}</span></summary>
    <table class="usage-table">
      <thead><tr><th>모델</th><th>응답</th>${USAGE_KEYS.map(([, l]) => `<th>${l}</th>`).join('')}<th>합계</th></tr></thead>
      <tbody>${rows
        .map(([m, v]) => `<tr><td title="${esc(m)}">${esc(modelName(m))}</td><td>${exact(v.messages)}</td>${USAGE_KEYS.map(([k]) => `<td>${tok(v[k])}</td>`).join('')}<td><b>${tok(tokSum(v))}</b></td></tr>`)
        .join('')}</tbody>
      ${rows.length > 1 ? `<tfoot><tr><td>합계</td><td>${exact(u.total.messages)}</td>${USAGE_KEYS.map(([k]) => `<td>${tok(u.total[k])}</td>`).join('')}<td><b>${tok(tokSum(u.total))}</b></td></tr></tfoot>` : ''}
    </table>
    <p class="muted u-note">대화 기록의 usage 를 같은 응답은 한 번씩만 세었어요${u.subagents ? ` · 서브에이전트 기록 ${u.subagents}개 포함` : ''}. 금액은 요금제마다 달라 표시하지 않아요.</p>
  </details>`;
}

function usageOverviewHtml(o) {
  if (!o) return '<p class="muted">사용량을 세는 중이에요…</p>';
  if (!o.week.messages) return '<p class="muted">최근 7일 동안 토큰 사용 기록이 없어요.</p>';
  const days = Object.entries(o.daily).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const maxDay = Math.max(1, ...days.map(([, v]) => tokSum(v)));
  const dayLabel = (k) => { const [, mm, dd] = k.split('-'); return `${+mm}/${+dd}`; };
  const models = modelRows(o.byModel);
  const weekTotal = Math.max(1, tokSum(o.week));
  const maxRank = Math.max(1, ...o.ranking.map((r) => tokSum(r.week)));
  const card = (label, u, byModel) => `<div class="u-card">
      <span class="muted">${label}</span>
      <b class="u-big">${tok(tokSum(u))}</b>
      <div class="u-parts">${usageParts(u)}</div>
      <div class="muted u-sub">응답 ${exact(u.messages)}번${byModel ? ` · ${modelRows(byModel).map(([m]) => esc(modelName(m))).join(', ')}` : ''}</div>
    </div>`;
  return `
    <div class="u-cards">
      ${card('오늘', o.today, o.todayByModel)}
      ${card(`최근 ${o.days}일`, o.week, o.byModel)}
      <div class="u-card u-chart" title="날짜별 토큰 (입력·출력·캐시 모두)">
        <span class="muted">날짜별</span>
        <div class="u-bars">${days
          .map(([k, v]) => `<div class="u-bar" title="${dayLabel(k)} · ${exact(tokSum(v))} 토큰"><i style="height:${Math.max(tokSum(v) ? 3 : 0, Math.round((tokSum(v) / maxDay) * 100))}%"></i><small>${dayLabel(k)}</small></div>`)
          .join('')}</div>
      </div>
    </div>
    <div class="u-cols">
      <section class="u-panel">
        <h3>모델별 <small class="muted">최근 ${o.days}일</small></h3>
        <ul class="u-models-list">${models
          .map(([m, v]) => `<li><span title="${esc(m)}">${esc(modelName(m))}</span><span class="u-meter"><i style="width:${((tokSum(v) / weekTotal) * 100).toFixed(1)}%"></i></span>${tok(tokSum(v))}<small class="muted">출력 ${tok(v.output)}</small></li>`)
          .join('')}</ul>
      </section>
      <section class="u-panel">
        <h3>많이 쓴 세션 <small class="muted">최근 ${o.days}일</small></h3>
        <ol class="u-rank">${o.ranking
          .slice(0, 8)
          .map((r) => {
            const st = STATUS[r.status] || STATUS.ended;
            return `<li ${r.title ? `data-id="${r.id}"` : ''}><span class="dot ${st.cls}"></span><span class="u-title">${esc(r.title || `(목록에 없는 세션 ${r.id.slice(0, 8)})`)}</span><span class="u-meter"><i style="width:${((tokSum(r.week) / maxRank) * 100).toFixed(1)}%"></i></span>${tok(tokSum(r.week))}</li>`;
          })
          .join('')}</ol>
      </section>
    </div>
    <p class="muted u-note">입력·출력·캐시 쓰기·캐시 읽기 토큰을 모두 더한 값이에요. 금액은 요금제마다 달라 표시하지 않아요.</p>`;
}

// ---------- 남은 사용량 (요금제 한도) ----------

const PLAN = { pro: 'Pro', max: 'Max', max5x: 'Max 5x', max20x: 'Max 20x', team: 'Team', enterprise: 'Enterprise', free: 'Free' };
/** 초기화까지 남은 시간 — 「2시간 14분 뒤」「3일 5시간 뒤」 */
function untilText(ms) {
  if (!ms) return '';
  const left = ms - Date.now();
  if (left <= 0) return '곧 초기화';
  const m = Math.round(left / 60000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const mm = m % 60;
  return `${d ? `${d}일 ` : ''}${h ? `${h}시간 ` : ''}${!d && mm ? `${mm}분 ` : ''}`.trim() + ' 뒤 초기화';
}
function resetClock(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  const wd = '일월화수목금토'[d.getDay()];
  const hm = d.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  return sameDay ? `오늘 ${hm}` : `${d.getMonth() + 1}/${d.getDate()}(${wd}) ${hm}`;
}
function limitCard(label, hint, w) {
  if (!w) return `<div class="l-card"><span class="muted">${label}</span><b class="u-big muted">—</b><div class="muted u-sub">값 없음</div></div>`;
  const sev = w.locked ? 'critical' : w.severity || 'normal';
  return `<div class="l-card ${sev}" title="${esc(`${label} 한도의 ${w.used}% 사용`)}">
      <div class="l-top"><span class="muted">${label} <small>${hint}</small></span><span class="l-used">사용 ${Math.round(w.used)}%</span></div>
      <div class="l-num"><b class="u-big">${Math.round(w.remaining)}<small>%</small></b><span class="muted">남음</span></div>
      <div class="l-meter"><i style="width:${Math.max(0, Math.min(100, w.remaining)).toFixed(1)}%"></i></div>
      <div class="muted u-sub">${w.locked ? '잠김 · ' : ''}${untilText(w.resetsAt)}${w.resetsAt ? ` · ${resetClock(w.resetsAt)}` : ''}</div>
    </div>`;
}
function limitsHtml(l) {
  if (!l) return '<p class="muted">한도를 묻는 중이에요…</p>';
  if (!l.ok) return `<p class="muted">남은 사용량을 가져오지 못했어요 — ${esc(l.error || '알 수 없는 오류')} <button class="link" data-limits-refresh>다시 시도</button></p>`;
  const extra = (l.extra || []).map((w) => limitCard(esc(w.label), '', w)).join('');
  const mins = Math.max(0, Math.round((Date.now() - (l.staleSince || l.at)) / 60000));
  return `<div class="l-cards">${limitCard('5시간', '세션 한도', l.fiveHour)}${limitCard('주간', '7일 한도', l.weekly)}${extra}</div>
    <p class="muted u-note">${l.plan ? `${esc(PLAN[l.plan] || l.plan)} 요금제 · ` : ''}${mins ? `${mins}분 전에 확인` : '방금 확인'}${l.error ? ` · 최근 확인 실패: ${esc(l.error)}` : ''} · 5분마다 새로 확인 <button class="link" data-limits-refresh>지금 확인</button></p>`;
}
function paintLimits() {
  const el = $('limits-ov');
  if (el) el.innerHTML = limitsHtml(state.limits);
}
async function refreshLimits() {
  const l = await api.limits();
  if (l) state.limits = l;
  paintLimits();
}

/** 개요가 떠 있을 때 사용량만 새로 받아 바꿔 끼운다 */
async function refreshUsage() {
  const u = await api.usage();
  if (!u) return;
  const changed = !state.usage || state.usage.at !== u.at;
  state.usage = u;
  const el = $('usage-ov');
  if (el && changed) el.innerHTML = usageOverviewHtml(u);
}

// ---------- 개요 ----------

function renderOverview() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const base = shown();
  const todays = base.filter((s) => s.lastAt >= today.getTime());
  const by = (k) => base.filter((s) => s.status === k);
  const tile = (k) => `<button class="tile ${STATUS[k].cls}" data-filter="${k}"><b>${by(k).length}</b><span>${STATUS[k].label}</span></button>`;
  const attention = [...by('needsInput'), ...by('working')].slice(0, 6);
  $('overview').innerHTML = `
    <h2>지금</h2>
    <div class="tiles">${tile('needsInput')}${tile('working')}${tile('idle')}${tile('ended')}</div>
    <h2>지금 볼 세션</h2>
    ${
      attention.length
        ? `<ul class="attention">${attention
            .map(
              (s) => `<li data-id="${s.id}"><span class="dot ${STATUS[s.status].cls}"></span><div><b>${esc(s.title)}</b><p>${esc(
                oneLine(s.pendingQuestion || s.lastText || s.lastPrompt, 160),
              )}</p></div><time>${ago(s.lastAt)}</time></li>`,
            )
            .join('')}</ul>`
        : '<p class="muted">작업 중이거나 답을 기다리는 세션이 없어요.</p>'
    }
    <h2>남은 사용량 <small>요금제 한도</small></h2>
    <div id="limits-ov">${limitsHtml(state.limits)}</div>
    <h2>토큰 사용량 <small>금액 없이 토큰만</small></h2>
    <div id="usage-ov">${usageOverviewHtml(state.usage)}</div>
    <h2>팀 <button class="link" data-team-new>+ 새 팀</button></h2>
    ${teamsHtml()}
    <h2>오늘 <small>${todays.length}개 세션</small></h2>
    ${
      todays.length
        ? `<ul class="today">${todays
            .map((s) => `<li data-id="${s.id}"><time>${clock(s.startedAt)}–${clock(s.lastAt)}</time><b>${esc(s.title)}</b><span>${esc(folderOf(s))}</span></li>`)
            .join('')}</ul>`
        : '<p class="muted">오늘 활동한 세션이 없어요.</p>'
    }`;
  refreshUsage();
  refreshLimits();
}

function teamsHtml() {
  if (!state.teams.length) return '<p class="muted">팀을 만들면 역할별로 세션을 띄우고, 팀장이 팀원에게 일을 나눠 맡겨요.</p>';
  return `<div class="teams">${state.teams
    .map((t) => {
      const mine = state.sessions.filter((s) => s.member && s.member.teamId === t.id);
      const roles = t.roles
        .map((r) => {
          const list = mine.filter((s) => s.member.roleId === r.id);
          const live = list.filter(paneWorthy).sort(byActivity);
          const rest = list.length - live.length;
          return `<li><span class="role">${esc(r.name)}${leadTag(t, r)}</span><span class="dots">${
            live.map((s) => `<button class="dot ${STATUS[s.status].cls}" data-id="${s.id}" title="${esc(s.title)} · ${STATUS[s.status].label}"></button>`).join('')
          }${rest ? `<span class="more" title="끝났거나 닫은 세션">${live.length ? '+' : '지난 '}${rest}</span>` : ''}${list.length ? '' : '<span class="muted">-</span>'}</span></li>`;
        })
        .join('');
      const busy = mine.filter((s) => s.status === 'working').length;
      const need = mine.filter((s) => s.status === 'needsInput').length;
      return `<section class="team-card" style="--c:${esc(t.color)}">
        <header><span><b class="ws-link" data-workspace="${t.id}" data-rename="team:${t.id}" title="워크스페이스 열기">${esc(t.name)}</b>${pencil(`team:${t.id}`)}</span><span class="muted">${[need ? `입력 필요 ${need}` : '', busy ? `작업 중 ${busy}` : ''].filter(Boolean).join(' · ')}</span></header>
        ${t.description ? `<p class="muted">${esc(t.description)}</p>` : ''}
        <ul class="roles">${roles}</ul>
        <footer><button class="primary" data-team-task="${t.id}">일 맡기기</button><button data-workspace="${t.id}">워크스페이스</button><button data-team-edit="${t.id}">수정</button></footer>
      </section>`;
    })
    .join('')}</div>`;
}

// ---------- 팀 워크스페이스 (herdr 처럼 팀원 세션을 타일로) ----------

const paneCache = new Map(); // sessionId -> { key, events }
/** 타일·점으로 보일 세션 — 닫지 않았고, 움직이고 있거나 최근에 쉰 세션 */
const paneWorthy = (s) => !s.hidden && (s.status !== 'ended' || Date.now() - (s.lastAt || 0) < RECENT_MS);
const RANK = { needsInput: 0, working: 1, idle: 2, ended: 3 };
const byActivity = (a, b) => RANK[a.status] - RANK[b.status] || (b.lastAt || 0) - (a.lastAt || 0);
/** 역할 이름이 이미 '팀장' 이면 표시를 겹치지 않는다 */
const leadTag = (t, r) => (r.id === t.leadRoleId && r.name.trim() !== '팀장' ? ' <em>팀장</em>' : '');
function paneEventsHtml(events) {
  const tail = events.slice(-14);
  return tail
    .map((e) => {
      if (e.kind === 'user') return `<div class="pe user${e.pending ? ' pending' : ''}">${esc(oneLine(e.text, 220))}${e.images && e.images.length ? ` <span class="muted">${ICON.image} ${e.images.length}</span>` : ''}</div>`;
      if (e.kind === 'assistant') return `<div class="pe assistant md">${renderMarkdown(e.text.length > 900 ? e.text.slice(0, 900) + '…' : e.text)}</div>`;
      return `<div class="pe tool ${e.error ? 'err' : ''} ${e.done ? '' : 'run'}"><span class="tname">${esc(e.name)}</span> ${esc(oneLine(e.text, 90))}</div>`;
    })
    .join('');
}
function renderWorkspace() {
  const t = state.teams.find((x) => x.id === state.workspace);
  if (!t) { state.workspace = null; return; }
  const members = state.sessions.filter((x) => x.member && x.member.teamId === t.id);
  const c = (k) => members.filter((x) => x.status === k).length;
  const panes = [];
  let older = 0;
  for (const r of t.roles) {
    const all = members.filter((x) => x.member.roleId === r.id);
    const list = state.wsShowOld ? all.filter((x) => !x.hidden).sort(byActivity) : all.filter(paneWorthy).sort(byActivity);
    older += all.length - list.length;
    for (const m of list) panes.push({ r, m });
    if (!list.length) panes.push({ r, m: null });
  }
  const ws = $('workspace');
  const sig = panes.map((p) => (p.m ? `${p.m.id}:${p.m.status}:${p.m.lastAt}` : `empty:${p.r.id}`)).join('|') + `|${t.name}|${t.color}|${older}|${state.wsShowOld}`;
  if (ws.dataset.sig === sig) return;
  // 타일 안에서 쓰던 입력은 지키며 다시 그린다
  const drafts = {};
  ws.querySelectorAll('.pane textarea').forEach((ta) => { if (ta.value) drafts[ta.dataset.pane] = ta.value; });
  const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.pane : null;
  ws.dataset.sig = sig;
  ws.style.setProperty('--c', t.color);
  ws.innerHTML = `
    <header class="ws-head">
      <span class="swatch big"></span>
      <div><h2><span data-rename="team:${t.id}">${esc(t.name)}</span>${pencil(`team:${t.id}`)}</h2><p class="muted">${esc(t.description || t.cwd || '')}</p></div>
      <span class="ws-stats">${c('needsInput') ? `<span class="pill needs">입력 필요 ${c('needsInput')}</span>` : ''}${c('working') ? `<span class="pill working">작업 중 ${c('working')}</span>` : ''}</span>
      ${older || state.wsShowOld ? `<button class="ghost" data-ws-old>${state.wsShowOld ? '지난 세션 숨기기' : `지난 세션 ${older}개 보기`}</button>` : ''}
      <button class="primary" data-team-task="${t.id}">일 맡기기</button>
      <button class="ghost" data-team-edit="${t.id}">팀 수정</button>
      <button class="ghost" data-ws-close>닫기</button>
    </header>
    <div class="panes" style="--n:${Math.min(3, Math.max(1, panes.length))}">
      ${panes
        .map(({ r, m }) => {
          if (!m)
            return `<section class="pane empty"><header><b data-rename="role:${t.id}:${r.id}">${esc(r.name)}</b>${pencil(`role:${t.id}:${r.id}`)}${leadTag(t, r)}</header><div class="pane-body"><p class="muted">지금 이 역할로 도는 세션이 없어요.</p><button class="ghost" data-role-start="${t.id}:${r.id}">이 역할로 시작</button></div></section>`;
          const st = STATUS[m.status];
          const cached = paneCache.get(m.id);
          return `<section class="pane ${st.cls}" data-pane-id="${m.id}">
            <header><span class="dot ${st.cls}"></span><b data-rename="role:${t.id}:${r.id}" title="두 번 클릭해 역할 이름 바꾸기">${esc(r.name)}</b>${leadTag(t, r)}<span class="ptitle" data-rename="session:${m.id}" title="${esc(m.title)} — 두 번 클릭해 이름 바꾸기">${esc(m.title)}</span>${pencil(`session:${m.id}`)}<time>${ago(m.lastAt)}</time><button class="ghost sm" data-id="${m.id}">열기</button></header>
            ${m.status === 'needsInput' ? `<div class="ask sm">${ICON.ask}<span>${esc(m.pendingQuestion || m.waitingFor || '답을 기다려요')}</span></div>` : ''}
            <div class="pane-body" data-body="${m.id}">${cached ? paneEventsHtml(cached.events) : '<p class="muted">불러오는 중…</p>'}</div>
            <form class="pane-input" data-send="${m.id}"><textarea rows="1" data-pane="${m.id}" placeholder="${esc(r.name)}에게 보내기 (↵)">${esc(drafts[m.id] || '')}</textarea></form>
          </section>`;
        })
        .join('')}
    </div>`;
  if (focused) { const ta = ws.querySelector(`textarea[data-pane="${focused}"]`); if (ta) { ta.focus(); ta.selectionStart = ta.value.length; } }
  ws.querySelectorAll('.pane-body').forEach((b) => (b.scrollTop = b.scrollHeight));
  for (const { m } of panes) if (m) loadPane(m);
}
async function loadPane(m) {
  const key = `${m.lastAt}:${m.status}`;
  const c = paneCache.get(m.id);
  if (c && c.key === key) return;
  const { events } = await api.timeline(m.id, 60);
  paneCache.set(m.id, { key, events });
  const body = document.querySelector(`[data-body="${m.id}"]`);
  if (!body) return;
  const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  body.innerHTML = paneEventsHtml(events);
  if (atBottom || !c) body.scrollTop = body.scrollHeight;
}
function openWorkspace(id) {
  state.workspace = id;
  state.selected = null;
  $('workspace').dataset.sig = '';
  showMain();
}
function showMain() {
  const ws = !state.selected && !!state.workspace;
  $('overview').hidden = !!state.selected || ws;
  $('workspace').hidden = !ws;
  $('detail').hidden = !state.selected;
  renderList();
  if (state.selected) refreshDetail(true);
  else if (ws) renderWorkspace();
  else renderOverview();
}
document.addEventListener('keydown', (e) => {
  const ta = e.target.closest && e.target.closest('.pane-input textarea');
  if (ta && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ta.form.requestSubmit(); }
});
document.addEventListener('submit', async (e) => {
  const f = e.target.closest('[data-send]');
  if (!f) return;
  e.preventDefault();
  const ta = f.querySelector('textarea');
  const text = ta.value.trim();
  if (!text) return;
  ta.disabled = true;
  const s = state.sessions.find((x) => x.id === f.dataset.send);
  if (s && s.sendMode === 'copy' && !confirm('Claude 앱에서 열려 있는 세션이에요. 복사본을 백그라운드에서 띄워 이어서 할까요?')) { ta.disabled = false; return; }
  const r = await api.send(f.dataset.send, text, []);
  ta.disabled = false;
  if (r.ok) ta.value = '';
  showResult(r, s);
});

// ---------- 이름 바꾸기 ----------
// data-rename="team:<id>" | "role:<teamId>:<roleId>" | "session:<id>" 를 두 번 클릭하거나 옆의 ✎ 를 누른다
const pencil = (key) => `<button class="pencil" data-rename-btn="${esc(key)}" title="이름 바꾸기" aria-label="이름 바꾸기">${ICON.pencil}</button>`;
function startRename(el) {
  if (!el || el.querySelector('input.rename')) return;
  const [kind, ...ids] = el.dataset.rename.split(':');
  const s = kind === 'session' ? state.sessions.find((x) => x.id === ids[0]) : null;
  const old = el.textContent.trim();
  const input = document.createElement('input');
  input.className = 'rename';
  input.value = old;
  input.placeholder = s ? `비우면 원래 이름 (${s.autoTitle || ''})` : '';
  el.textContent = '';
  el.appendChild(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    el.textContent = save && (name || kind === 'session') ? name || (s && s.autoTitle) || old : old;
    if (!save || name === old) return;
    if (!name && kind !== 'session') return toast('이름을 비울 수 없어요', { kind: 'err' });
    const r = await api.rename(kind, ids, name);
    if (!r.ok) { el.textContent = old; return toast(r.message, { kind: 'err' }); }
    toast(name ? `「${name}」(으)로 바꿨어요` : '원래 이름으로 돌렸어요');
    if (kind !== 'session') await loadTeams();
    $('workspace').dataset.sig = '';
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('blur', () => finish(true));
}
document.addEventListener('dblclick', (e) => {
  const el = e.target.closest('[data-rename]');
  if (el) { e.preventDefault(); e.stopPropagation(); startRename(el); }
}, true);
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-rename-btn]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  startRename(document.querySelector(`[data-rename="${CSS.escape(b.dataset.renameBtn)}"]`));
}, true);

// ---------- 팀 편집 ----------

let editingTeam = null;
function roleRow(r = {}) {
  const li = document.createElement('li');
  li.className = 'role-row';
  li.dataset.id = r.id || '';
  li.innerHTML = `
    <div class="grid2">
      <input class="r-name" placeholder="역할 이름 (예: 개발자)" value="${esc(r.name || '')}" />
      <select class="r-mode" title="이 역할로 띄울 때의 권한 모드">
        ${modeOptions(r.permissionMode || 'bypassPermissions')}
      </select>
      <select class="r-model">
        ${[['default', '기본 모델'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']].map(([v, l]) => `<option value="${v}" ${r.model === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <textarea class="r-inst" rows="2" placeholder="이 역할의 지침">${esc(r.instructions || '')}</textarea>
    <div class="role-bar"><label class="inline"><input type="radio" name="lead" class="r-lead" ${r.lead ? 'checked' : ''} /> 이 역할이 팀장</label><button type="button" class="ghost danger r-del">빼기</button></div>`;
  li.querySelector('.r-del').onclick = () => li.remove();
  $('team-roles').appendChild(li);
}
function fillTeamForm(t) {
  $('team-name').value = t.name || '';
  $('team-color').value = t.color || '#5b5bd6';
  $('team-cwd').value = t.cwd || '';
  $('team-desc').value = t.description || '';
  $('team-roles').innerHTML = '';
  (t.roles || []).forEach((r, i) => roleRow({ ...r, lead: t.leadRoleId ? r.id === t.leadRoleId : i === 0 }));
}
async function openTeamEditor(id) {
  editingTeam = id ? state.teams.find((t) => t.id === id) : null;
  $('team-dialog-title').textContent = editingTeam ? '팀 수정' : '새 팀';
  $('team-delete').hidden = !editingTeam;
  $('team-presets').hidden = !!editingTeam;
  $('team-presets').innerHTML = '틀로 시작: ' + Object.entries(state.presets).map(([k, p]) => `<button type="button" class="ghost" data-preset="${k}">${esc(p.name)}</button>`).join('');
  $('team-presets').querySelectorAll('[data-preset]').forEach((b) => (b.onclick = () => fillTeamForm({ ...state.presets[b.dataset.preset], cwd: $('team-cwd').value })));
  fillTeamForm(editingTeam || { roles: [{ name: '팀장', permissionMode: 'bypassPermissions' }, { name: '팀원', permissionMode: 'bypassPermissions' }] });
  $('team-dialog').showModal();
}
$('team-add-role').onclick = () => roleRow({ permissionMode: 'bypassPermissions' });
$('team-cancel').onclick = () => $('team-dialog').close();
$('team-pick').onclick = async () => { const p = await api.pickFolder(); if (p) $('team-cwd').value = p; };
$('team-delete').onclick = async () => {
  if (!editingTeam || !confirm(`「${editingTeam.name}」 팀을 지울까요? 세션은 그대로 남고 팀 소속만 지워져요.`)) return;
  await api.deleteTeam(editingTeam.id);
  $('team-dialog').close();
  await loadTeams();
};
$('team-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const rows = [...$('team-roles').children];
  const roles = rows.map((li) => ({
    id: li.dataset.id || undefined,
    name: li.querySelector('.r-name').value,
    permissionMode: li.querySelector('.r-mode').value,
    model: li.querySelector('.r-model').value,
    instructions: li.querySelector('.r-inst').value,
  }));
  const leadIdx = rows.findIndex((li) => li.querySelector('.r-lead').checked);
  const r = await api.saveTeam({
    id: editingTeam && editingTeam.id,
    name: $('team-name').value,
    color: $('team-color').value,
    cwd: $('team-cwd').value,
    description: $('team-desc').value,
    roles,
    leadRoleId: leadIdx >= 0 ? roles[leadIdx].id || `__${leadIdx}` : undefined,
  });
  if (!r.ok) return toast(r.message, { kind: 'err' });
  // 새 역할이 팀장이면 저장 뒤 ID 로 다시 맞춘다
  if (leadIdx >= 0 && !roles[leadIdx].id) await api.saveTeam({ ...r.team, leadRoleId: r.team.roles[leadIdx].id });
  $('team-dialog').close();
  toast('팀을 저장했어요');
  await loadTeams();
});

async function loadTeams() {
  const r = await api.teams();
  state.teams = r.teams || [];
  state.presets = r.presets || {};
  showMain();
}

// ---------- 상세 ----------

/** 상세 머리 — 뒤로 · 상태 점 + 이름 · (떠 있으면) 멈추기 · ⋯ 메뉴. 나머지 정보·동작은 ⋯ 안에 둔다 */
function renderHead(s) {
  const st = STATUS[s.status];
  const head = $('detail-head');
  // 메뉴를 펼쳐 두고 고르는 동안에는 다시 그리지 않는다 (선택 상자가 닫히지 않게)
  if (state.menu === 'head' && head.dataset.sid === s.id) { renderComposerHint(s); return; }
  head.dataset.sid = s.id;
  const backTo = state.workspace ? (state.teams.find((x) => x.id === state.workspace) || {}).name || '개요' : '개요';
  const started = s.startedAt ? new Date(s.startedAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '-';
  const info = [
    ['상태', `${st.label}${s.statusAt ? ` · ${ago(s.statusAt)}` : ''}`],
    folderOf(s) ? ['폴더', esc(folderOf(s))] : null,
    s.branch ? ['브랜치', `<span class="branch">${esc(s.branch)}</span>`] : null,
    ['시작', `${started} · 지시 ${s.userTurns}번`],
    ['권한', `<span class="mode-pill ${esc(s.permissionMode || '')}" id="mode-now" title="대화 기록에 남은 마지막 권한 모드">${esc(s.permissionMode ? modeLabel(s.permissionMode) : '기록 없음')}</span>`],
    s.renamed ? ['원래 이름', esc(s.autoTitle)] : null,
  ].filter(Boolean);
  const running = canAttach(s);
  head.innerHTML = `
    <div class="h-bar">
      <button class="back" id="back" title="${esc(backTo)}(으)로 돌아가기 (esc)" aria-label="${esc(backTo)}(으)로 돌아가기">${ICON.back}</button>
      <h2><span class="dot ${st.cls}" title="${st.label}${s.statusAt ? ` · ${ago(s.statusAt)}` : ''}"></span><span class="h-title" data-rename="session:${s.id}" title="${esc(s.title)} — 두 번 클릭해 이름 바꾸기">${esc(s.title)}</span>${pencil(`session:${s.id}`)}</h2>
      ${running ? '<button id="stop" class="h-btn danger" title="세션을 멈춰요. 기록은 남고 다시 보내면 이어서 해요">멈추기</button>' : ''}
      <div class="menu-wrap">
        <button class="h-btn icon" data-menu-btn="head" title="정보·동작" aria-label="정보·동작" aria-haspopup="menu" aria-expanded="${state.menu === 'head'}">${ICON.more}</button>
        <div class="menu" data-menu="head" role="menu" ${state.menu === 'head' ? '' : 'hidden'}>
          <dl class="menu-info">${info.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
          ${usageHeadHtml(s)}
          <hr>
          <label class="menu-field"><span>팀</span><select id="assign-team">
            <option value="">팀 없음</option>
            ${state.teams.map((t) => `<optgroup label="${esc(t.name)}">${t.roles.map((r) => `<option value="${t.id}:${r.id}" ${s.member && s.member.teamId === t.id && s.member.roleId === r.id ? 'selected' : ''}>${esc(t.name)} · ${esc(r.name)}</option>`).join('')}</optgroup>`).join('')}
          </select></label>
          <label class="menu-field" title="이 세션을 이어갈 때 쓸 권한 모드${s.sendMode === 'attach' ? ' — 지금 떠 있는 세션에는 다음에 이어갈 때부터 적용돼요' : ''}"><span>권한</span><select id="session-mode" class="mode-select">
            <option value="">기본값 따르기</option>
            ${MODES.map(([v, l]) => `<option value="${v}" ${s.modeOverride === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
          </select></label>
          <hr>
          ${running ? `<button class="mi" id="term-toggle">${termOpenFor(s) ? '터미널 닫기' : '터미널 보기'}</button>` : ''}
          ${s.cwd && folderOf(s) ? '<button class="mi" id="open-folder">Finder 에서 폴더 열기</button>' : ''}
          <button class="mi keep" id="copy-id">세션 ID 복사</button>
          <hr>
          ${s.hidden ? '<button class="mi" id="unhide-one">목록에 다시 보이기</button>' : '<button class="mi" id="close-one" title="대화 기록은 그대로고, 새 활동이 생기면 다시 보여요">목록에서 닫기</button>'}
          <button class="mi danger" id="trash-session" title="세션을 목록에서 지우고 대화 기록은 휴지통으로 옮겨요">세션 삭제…</button>
        </div>
      </div>
    </div>`;
  $('back').onclick = () => select(null);
  const co = $('close-one');
  if (co) co.onclick = () => closeSessions([s.id], `「${oneLine(s.title, 40)}」 세션을 닫았어요`);
  const uo = $('unhide-one');
  if (uo) uo.onclick = async () => { await reopenSessions([s.id]); closeMenus(); renderHead({ ...s, hidden: false }); };
  const uh = $('usage-head');
  if (uh) uh.addEventListener('toggle', () => (state.usageOpen = uh.open));
  const of = $('open-folder');
  if (of) of.onclick = () => api.openFolder(s.cwd);
  $('assign-team').onchange = async (e) => {
    const [teamId, roleId] = e.target.value ? e.target.value.split(':') : [null, null];
    await api.assign(s.id, teamId, roleId);
    toast(teamId ? '팀에 넣었어요' : '팀에서 뺐어요');
  };
  const tt = $('term-toggle');
  if (tt) tt.onclick = () => (termOpenFor(s) ? closeTermPanel(true) : openTermPanel(s));
  $('session-mode').onchange = async (e) => {
    const r = await api.setSessionMode(s.id, e.target.value || null);
    if (!r.ok) return toast(r.message, { kind: 'err' });
    state.settings = r.settings;
    s.modeOverride = e.target.value || null;
    toast(e.target.value ? `이 세션은 「${modeLabel(e.target.value)}」로 이어가요${s.sendMode === 'attach' ? ' (지금 떠 있는 동안은 그대로)' : ''}` : '이 세션은 기본 권한 모드를 따라요');
  };
  const sp = $('stop');
  if (sp) sp.onclick = async () => {
    if (!confirm(`「${s.title}」 세션을 멈출까요? 대화 기록은 남고, 나중에 지시를 보내면 이어서 해요.`)) return;
    showResult(await api.stop(s.agent.id), s);
  };
  renderComposerHint(s);
  $('trash-session').onclick = () => trashSession(s);
  $('copy-id').onclick = async (e) => {
    await api.copy(s.resumeId || s.id);
    e.target.textContent = '복사했어요';
    setTimeout(() => (e.target.textContent = '세션 ID 복사'), 1200);
  };
}

// ---------- ⋯ 메뉴 (상세 머리·사이드바 보기) ----------
function closeMenus() {
  if (!state.menu) return;
  state.menu = null;
  document.querySelectorAll('.menu').forEach((m) => (m.hidden = true));
  document.querySelectorAll('[data-menu-btn]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-menu-btn]');
  if (btn) {
    const key = btn.dataset.menuBtn;
    const open = state.menu !== key;
    closeMenus();
    if (open) {
      state.menu = key;
      const m = document.querySelector(`.menu[data-menu="${key}"]`);
      if (m) m.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
    }
    e.stopPropagation();
    return;
  }
  if (!e.target.closest('.menu')) return closeMenus();
  // 메뉴 안의 동작을 누르면 그 동작이 돈 뒤 닫는다 (복사처럼 결과를 보여 줄 것은 열어 둔다)
  const mi = e.target.closest('.mi');
  if (mi && !mi.classList.contains('keep')) setTimeout(closeMenus, 0);
}, true);

/** 보낸 말 끝에 붙은 첨부 안내(main.js withAttachments)는 글 대신 그림·동영상으로 보여 준다. 동영상에서 뽑은 프레임은 빼고 원본만 */
const ATTACH_MARK = '\n---\n첨부 파일 (Read 도구로 열어서 보세요):';
function splitAttachments(text) {
  const t = String(text || '');
  const i = t.indexOf(ATTACH_MARK);
  if (i < 0) return { body: t, media: '' };
  const paths = [];
  for (const line of t.slice(i + ATTACH_MARK.length).split('\n')) {
    const mm = line.match(/^- (?:이미지|동영상|파일) .*?: (\/.+)$/);
    if (mm) paths.push(mm[1].trim());
  }
  const names = paths.map((p) => p.split('/').pop().replace(/^[a-z0-9]{6}-/, ''));
  return {
    body: t.slice(0, i).trim(),
    media: ForgeMedia.previews(paths.join('\n')) + (paths.length ? `<div class="attach-names muted small">첨부 ${paths.length}개 · ${esc(names.join(', '))}</div>` : ''),
  };
}

function renderTimeline(events, truncated) {
  // 이어진 도구 호출은 한 묶음으로 접는다
  const blocks = [];
  for (const e of events) {
    const last = blocks[blocks.length - 1];
    if (e.kind === 'tool' && last && last.kind === 'tools') last.items.push(e);
    else if (e.kind === 'tool') blocks.push({ kind: 'tools', items: [e], at: e.at });
    else blocks.push(e);
  }
  const html = blocks.map((b, i) => {
    if (b.kind === 'user') {
      const tag = b.pending ? '<span class="tag">대기 중 · 하던 일 다음에 처리</span>' : b.midTurn ? '<span class="tag">작업 중에 보냄</span>' : '';
      // 기록에 uuid 가 남은 말만 고치거나 그 지점으로 되돌릴 수 있다
      const acts = b.uuid
        ? `<div class="msg-actions"><button type="button" data-edit="${esc(b.uuid)}" title="이 메시지를 고쳐 그 지점에서 갈라진 새 세션으로 보내요">✎ 수정</button><button type="button" data-rewind="${esc(b.uuid)}" class="danger" title="이 메시지와 그 뒤 기록을 지워요">⟲ 여기부터 지우기</button></div>`
        : '';
      const m = splitAttachments(b.text);
      return `<li class="ev user ${b.pending ? 'pending' : ''}" ${b.uuid ? `data-uuid="${esc(b.uuid)}"` : ''}><div class="bubble">${tag}${esc(m.body).replace(/\n/g, '<br>')}${ForgeMedia.thumbs(b.images)}${ForgeMedia.previews(m.body)}${m.media}</div>${acts}<time>${clock(b.at)}</time></li>`;
    }
    if (b.kind === 'assistant') return `<li class="ev assistant"><div class="md">${renderMarkdown(b.text)}</div>${ForgeMedia.previews(b.text)}<time>${clock(b.at)}</time></li>`;
    const key = `${b.at}-${i}`;
    const open = state.openGroups.has(key) || b.items.length <= 2 || i === blocks.length - 1 || b.items.some((t) => t.images && t.images.length);
    const errs = b.items.filter((t) => t.error).length;
    const running = b.items.some((t) => !t.done);
    const rows = b.items
      .map(
        (t) => `<div class="tool ${t.error ? 'err' : ''} ${t.done ? '' : 'run'}"><span class="tname">${esc(t.name)}</span><span class="targ">${esc(t.text)}</span>${
          t.error ? `<pre class="terr">${esc(oneLine(t.error, 400))}</pre>` : ''
        }${t.images && t.images.length ? ForgeMedia.thumbs(t.images) : ''}</div>`,
      )
      .join('');
    return `<li class="ev tools"><details data-key="${key}" ${open ? 'open' : ''}><summary>${ICON.chev}도구 ${b.items.length}개${errs ? ` · <span class="e">오류 ${errs}</span>` : ''}${
      running ? ' · <span class="r">실행 중</span>' : ''
    }</summary>${rows}</details></li>`;
  });
  state.userTexts = new Map(events.filter((e) => e.kind === 'user' && e.uuid).map((e) => [e.uuid, e.text]));
  settleOutbox(events);
  $('timeline').innerHTML = (truncated ? '<li class="ev note">이전 기록은 생략했어요</li>' : '') + html.join('') + outboxHtml(state.selected);
  $('timeline').querySelectorAll('details').forEach((d) =>
    d.addEventListener('toggle', () => (d.open ? state.openGroups.add(d.dataset.key) : state.openGroups.delete(d.dataset.key))),
  );
}

async function refreshDetail(force = false) {
  const s = state.sessions.find((x) => x.id === state.selected);
  if (!s) return;
  renderHead(s);
  renderAsk(s);
  autoTerm(s);
  if (state.editing && !force) return; // 고치는 중엔 입력이 날아가지 않게 그대로 둔다
  const key = `${s.id}:${s.lastAt}:${s.status}:${(s.queued || []).length}`;
  if (!force && key === state.lastTimelineKey) return;
  state.lastTimelineKey = key;
  const wrap = $('timeline-wrap');
  const { events, truncated } = await api.timeline(s.id);
  if (state.selected !== s.id) return;
  renderTimeline(events, truncated);
  // 채팅 앱처럼: 맨 아래에 있으면 새 메시지를 따라가고, 위로 올려 읽는 중이면 그대로 둔다
  if (force || state.stick) toBottom();
}

// ---------- 보낸 말 바로 보이기 ----------
// 끝난 세션은 claude 가 새로 떠서 기록을 쓰기까지 몇 초 걸린다. 그동안 보낸 말을 「보내는 중」으로 먼저 보여 준다
const OUTBOX_MS = 3 * 60 * 1000;
const squash = (t) => String(t || '').replace(/\s+/g, ' ').trim();
// 첨부 안내가 끝에 붙어 기록되므로 앞부분이 같으면 같은 말로 본다
const sameText = (logged, sent) => squash(logged).startsWith(squash(sent).slice(0, 80));
function settleOutbox(events) {
  const now = Date.now();
  state.outbox = state.outbox.filter((o) => {
    if (now - o.at > OUTBOX_MS) return false;
    if (o.sid !== state.selected) return true;
    return !events.some((e) => e.kind === 'user' && (e.at || 0) >= o.at - 5000 && sameText(e.text, o.text));
  });
}
function outboxHtml(sid) {
  return state.outbox
    .filter((o) => o.sid === sid)
    .map((o) => `<li class="ev user pending sending"><div class="bubble"><span class="tag">보내는 중</span>${esc(o.text).replace(/\n/g, '<br>')}</div><time>${clock(o.at)}</time></li>`)
    .join('');
}
function addOutbox(sid, text) {
  const o = { sid, text, at: Date.now() };
  state.outbox.push(o);
  if (state.selected === sid) {
    $('timeline').insertAdjacentHTML('beforeend', outboxHtml(sid).split('</li>').filter(Boolean).pop() + '</li>');
    toBottom();
  }
  return o;
}
function dropOutbox(o) {
  state.outbox = state.outbox.filter((x) => x !== o);
  if (state.selected === o.sid) { state.lastTimelineKey = null; refreshDetail(); }
}

function select(id) {
  if (termPanel && termPanel.sessionId !== id) closeTermPanel(false);
  if (id !== state.selected) state.askKey = null;
  // 세션을 열거나 바꾸면 항상 맨 아래(최신)에서 시작한다
  if (id !== state.selected || !state.selected) { state.stick = true; userScrollAt = 0; $('to-latest').hidden = true; }
  closeMenus();
  state.selected = id;
  state.editing = null;
  state.lastTimelineKey = null;
  state.openGroups.clear();
  showMain();
}

// ---------- 이전 메시지 수정 · 기록 지우기 ----------

function startEdit(uuid) {
  const li = document.querySelector(`#timeline li[data-uuid="${CSS.escape(uuid)}"]`);
  const s = state.sessions.find((x) => x.id === state.selected);
  if (!li || !s) return;
  if (state.editing) cancelEdit();
  state.editing = uuid;
  li.classList.add('editing');
  const text = (state.userTexts && state.userTexts.get(uuid)) || '';
  const box = document.createElement('form');
  box.className = 'edit-box';
  box.innerHTML = `<textarea rows="${Math.min(12, Math.max(3, text.split('\n').length + 1))}"></textarea>
    <div class="edit-bar"><span class="muted">이 메시지 앞에서 새 세션으로 갈라져요. 원래 대화는 그대로 남아요.</span>
    <button type="button" data-edit-cancel>취소</button><button type="submit" class="primary">갈라서 보내기 (⌘↵)</button></div>`;
  li.appendChild(box);
  const ta = box.querySelector('textarea');
  ta.value = text;
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); box.requestSubmit(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); }
  });
  box.querySelector('[data-edit-cancel]').onclick = cancelEdit;
  box.addEventListener('submit', async (e) => {
    e.preventDefault();
    const next = ta.value.trim();
    if (!next) return toast('보낼 내용이 없어요', { kind: 'err' });
    const btn = box.querySelector('[type="submit"]');
    btn.disabled = true;
    btn.textContent = '보내는 중…';
    const r = await api.editResend(s.id, uuid, next);
    btn.disabled = false;
    btn.textContent = '갈라서 보내기 (⌘↵)';
    if (!r.ok) return showResult(r, s);
    cancelEdit();
    if (r.newId) state.pendingSelect = r.newId;
    showResult(r, s);
  });
}
function cancelEdit() {
  state.editing = null;
  document.querySelectorAll('#timeline .edit-box').forEach((b) => b.remove());
  document.querySelectorAll('#timeline li.editing').forEach((li) => li.classList.remove('editing'));
  state.lastTimelineKey = null;
  refreshDetail();
}

const STOP_NOTE = (s) => (s.status !== 'ended' ? '\n\n세션이 떠 있어서 먼저 멈춘 뒤에 지워요.' : '');
async function rewindAt(uuid) {
  const s = state.sessions.find((x) => x.id === state.selected);
  if (!s) return;
  const text = oneLine(splitAttachments((state.userTexts && state.userTexts.get(uuid)) || '').body || '첨부만 보낸 메시지', 60);
  if (!confirm(`「${text}」 메시지와 그 뒤의 대화 기록을 지울까요?\n\n지우기 전 원본 기록은 휴지통에 남아요.${STOP_NOTE(s)}`)) return;
  const r = await api.rewind(s.id, uuid);
  if (r.ok) {
    state.lastTimelineKey = null;
    if (r.emptied) select(null);
  }
  showResult(r, s);
}
async function trashSession(s) {
  if (!confirm(`「${s.title}」 세션을 삭제할까요?\n\n대화 기록은 휴지통으로 옮겨져서 Finder 에서 되돌릴 수 있어요.${STOP_NOTE(s)}`)) return;
  const r = await api.trashSession(s.id);
  if (r.ok) {
    state.sessions = state.sessions.filter((x) => x.id !== s.id);
    select(null);
  }
  showResult(r, s);
}
$('timeline').addEventListener('click', (e) => {
  const ed = e.target.closest('[data-edit]');
  if (ed) { e.stopPropagation(); return startEdit(ed.dataset.edit); }
  const rw = e.target.closest('[data-rewind]');
  if (rw) { e.stopPropagation(); return rewindAt(rw.dataset.rewind); }
});

// ---------- 앱 안 내장 터미널 ----------
// 바깥 터미널 앱은 열지 않는다. 떠 있는 백그라운드 세션은 상세 화면 아래 패널에서 claude attach 로 붙는다.

const canAttach = (s) => !!(s && s.agent && s.agent.kind === 'background' && s.agent.id && s.status !== 'ended');
let termPanel = null; // { sessionId, shortId, h }
const termDismissed = new Set(); // 입력 대기에서 자동으로 연 패널을 사용자가 닫은 세션
const termOpenFor = (s) => !!(termPanel && s && termPanel.sessionId === s.id);

function openTermPanel(s) {
  if (!canAttach(s)) return null;
  if (termOpenFor(s) && !termPanel.h.exited) return termPanel.h;
  closeTermPanel(false);
  $('term-panel').hidden = false;
  $('term-note').textContent = `claude attach ${s.agent.id} · 닫아도 세션은 계속 돌아요`;
  const h = ForgeTerm.open($('term-host'), { kind: 'attach', shortId: s.agent.id }, {
    onExit: () => { $('term-note').textContent = '세션에서 떨어졌어요. 「터미널 보기」로 다시 붙을 수 있어요'; },
  });
  termPanel = { sessionId: s.id, shortId: s.agent.id, h };
  termDismissed.delete(s.id);
  renderHead(s);
  return h;
}
function closeTermPanel(byUser) {
  if (!termPanel) return;
  if (byUser) termDismissed.add(termPanel.sessionId);
  termPanel.h.close();
  termPanel = null;
  $('term-panel').hidden = true;
  const s = state.sessions.find((x) => x.id === state.selected);
  if (s && byUser) renderHead(s);
}
$('term-close').onclick = () => closeTermPanel(true);

/** 입력 대기 중인 백그라운드 세션은 터미널을 같이 띄워 화면 그대로 보이게 한다 */
function autoTerm(s) {
  if (s.status === 'needsInput' && canAttach(s) && !termOpenFor(s) && !termDismissed.has(s.id)) openTermPanel(s);
}

/** 키를 세션에 넣는다 — 패널이 없으면 먼저 붙고, 화면이 뜬 뒤 보낸다 */
async function sendKeys(s, ...chunks) {
  let h = termOpenFor(s) && !termPanel.h.exited ? termPanel.h : openTermPanel(s);
  if (!h) return toast('이 세션에는 붙을 수 없어요', { kind: 'err' });
  await h.ready;
  await new Promise((r) => setTimeout(r, 350));
  for (const c of chunks) { h.send(c); await new Promise((r) => setTimeout(r, 120)); }
  h.focus();
}

/** 로그인·폴더 신뢰는 창 하나에 내장 터미널을 띄워서 한다 */
let dialogTerm = null;
function openTermDialog(title, note, spec) {
  if (dialogTerm) dialogTerm.close();
  $('term-dialog-title').textContent = title;
  $('term-dialog-note').textContent = note;
  $('term-dialog').showModal();
  dialogTerm = ForgeTerm.open($('term-dialog-host'), spec, { onExit: (code) => { if (code === 0) checkAuth(); } });
}
function closeTermDialog() {
  if (dialogTerm) { dialogTerm.close(); dialogTerm = null; }
  if ($('term-dialog').open) $('term-dialog').close();
  checkAuth();
}
$('term-dialog-close').onclick = closeTermDialog;
$('term-dialog').addEventListener('cancel', (e) => { e.preventDefault(); closeTermDialog(); });
function openLogin() {
  openTermDialog('claude 로그인', '브라우저가 열리면 로그인하고, 끝났다고 나오면 닫으세요.', { kind: 'login' });
}
function openTrust(dir) {
  openTermDialog('폴더 신뢰하기', `${dir} — 신뢰 질문에 「Yes」를 고른 뒤 닫으세요. 다시 보내면 돼요.`, { kind: 'trust', cwd: dir });
}

// ---------- 입력 대기: 상세 화면에서 바로 답하기 ----------

function renderAsk(s) {
  const el = $('ask-panel');
  if (s.status !== 'needsInput') { el.hidden = true; el.innerHTML = ''; state.askKey = null; return; }
  const key = `${s.id}:${s.pendingQuestion || ''}:${s.waitingFor || ''}:${s.sendMode}`;
  if (key === state.askKey && !el.hidden) return; // 입력 중인 답이 날아가지 않게 같은 질문이면 그대로 둔다
  state.askKey = key;
  el.hidden = false;
  const question = s.pendingQuestion || (s.waitingFor === 'permission prompt' ? '도구를 써도 되는지 허락을 기다리고 있어요' : s.waitingFor) || '답을 기다리고 있어요';
  if (!canAttach(s)) {
    el.innerHTML = `<div class="q">❓ ${esc(question)}<small>Claude 앱에서 열린 세션이라 여기서는 답을 넣을 수 없어요. Claude 앱에서 답해 주세요.</small></div>`;
    return;
  }
  let opts = '';
  if (s.pendingOptions && s.pendingOptions.length) {
    opts = s.pendingOptions.map((q, qi) => `${s.pendingOptions.length > 1 ? `<div class="muted small">${qi + 1}. ${esc(q.question)}</div>` : ''}<div class="opts">${q.options
      .map((o, i) => `<button type="button" data-key="${qi}:${i + 1}"><kbd>${i + 1}</kbd>${esc(o)}</button>`).join('')}</div>`).join('');
  } else {
    opts = `<div class="opts">
      <button type="button" data-raw="1"><kbd>1</kbd>예, 허락</button>
      <button type="button" data-raw="2"><kbd>2</kbd>예, 다시 묻지 않기</button>
      <button type="button" data-raw="esc" class="no"><kbd>Esc</kbd>아니요</button>
    </div>`;
  }
  el.innerHTML = `<div class="q">❓ ${esc(question)}<small>아래 터미널에 실제 질문이 떠 있어요. 버튼을 누르거나 터미널에서 바로 골라도 돼요.</small></div>
    ${opts}
    <form class="free"><input id="ask-text" placeholder="직접 답하기 (다른 답을 적고 Enter)" autocomplete="off" /><button type="submit">답 보내기</button></form>`;
  el.querySelectorAll('[data-key]').forEach((b) => (b.onclick = () => sendKeys(s, b.dataset.key.split(':')[1])));
  el.querySelectorAll('[data-raw]').forEach((b) => (b.onclick = () => sendKeys(s, b.dataset.raw === 'esc' ? '\x1b' : b.dataset.raw)));
  el.querySelector('form').onsubmit = (e) => {
    e.preventDefault();
    const v = $('ask-text').value.trim();
    if (!v) return;
    $('ask-text').value = '';
    sendKeys(s, `\x1b[200~${v}\x1b[201~`, '\r');
  };
}

// ---------- 지시 보내기 ----------

// 보낼 때마다 보이는 모드 안내는 두지 않는다. 로그인이 필요할 때만 알린다.
function renderComposerHint(s) {
  $('composer-hint').textContent = state.loggedIn === false ? 'claude 로그인이 필요해요' : '';
  $('composer').dataset.mode = s.sendMode || '';
}

let toastTimer = null;
function toast(message, { kind = 'ok', actions = [] } = {}) {
  const el = $('toast');
  el.className = `show ${kind}`;
  el.innerHTML = `<span>${esc(message)}</span>${actions.map((a, i) => `<button data-toast="${i}">${esc(a.label)}</button>`).join('')}`;
  actions.forEach((a, i) => (el.querySelector(`[data-toast="${i}"]`).onclick = () => { a.run(); el.className = ''; }));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), actions.length ? 15000 : 4000);
}

function showResult(r, s, cwd) {
  if (r.ok) return toast(r.message || '완료');
  if (r.code === 'login') { state.loggedIn = false; renderAuth(); return toast(r.message, { kind: 'err', actions: [{ label: '로그인하기', run: () => openLogin() }] }); }
  const dir = cwd || (s && s.cwd);
  if (r.code === 'untrusted' && dir) return toast(r.message, { kind: 'err', actions: [{ label: '이 폴더 신뢰하기', run: () => openTrust(dir) }] });
  toast(r.message || '실패했어요', { kind: 'err' });
}

const composerTray = ForgeMedia.createTray($('composer-tray'), $('composer'));
$('composer-attach').onclick = () => composerTray.pick();

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const s = state.sessions.find((x) => x.id === state.selected);
  const text = $('composer-text').value.trim();
  if (!s || (!text && !composerTray.count)) return;
  if (s.sendMode === 'copy' && !confirm('Claude 앱에서 열려 있는 세션이에요. 복사본을 백그라운드에서 띄워 이어서 할까요?')) return;
  $('composer-send').disabled = true;
  $('composer-send').textContent = '보내는 중…';
  try {
    const attachments = await composerTray.prepare((m) => ($('composer-send').textContent = m));
    $('composer-send').textContent = '보내는 중…';
    const msg = text || '첨부한 파일을 봐 주세요.';
    const sent = addOutbox(s.id, msg);
    $('composer-text').value = '';
    const r = await api.send(s.id, msg, attachments);
    if (r.ok) composerTray.clear();
    else { dropOutbox(sent); if (!$('composer-text').value) $('composer-text').value = text; }
    showResult(r, s);
  } finally {
    $('composer-send').disabled = false;
    $('composer-send').textContent = '보내기';
  }
});
$('composer-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('composer').requestSubmit(); }
});

// ---------- 새 작업 ----------

const taskTray = ForgeMedia.createTray($('task-tray'), $('task-form'));
$('task-attach').onclick = () => taskTray.pick();

function fillRoles() {
  const t = state.teams.find((x) => x.id === $('task-team').value);
  $('task-role').disabled = !t;
  $('task-solo').hidden = !!t;
  $('task-role').innerHTML = t ? t.roles.map((r) => `<option value="${r.id}">${esc(r.name)}${r.id === t.leadRoleId ? ' (팀장)' : ''}</option>`).join('') : '<option value="">-</option>';
  if (t) {
    $('task-role').value = t.leadRoleId;
    if (t.cwd) {
      const sel = $('task-folder');
      if (![...sel.options].some((o) => o.value === t.cwd)) sel.insertAdjacentHTML('afterbegin', `<option value="${esc(t.cwd)}">${esc(t.cwd)}</option>`);
      sel.value = t.cwd;
    }
  }
}
$('task-team').onchange = fillRoles;

async function openNewTask(prefillCwd, teamId) {
  $('task-team').innerHTML = '<option value="">팀 없이</option>' + state.teams.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('');
  $('task-team').value = teamId || '';
  const folders = await api.recentFolders();
  const sel = $('task-folder');
  const cur = state.sessions.find((x) => x.id === state.selected);
  const want = prefillCwd || (cur && cur.cwdShort !== '폴더 없음' ? cur.cwd : null);
  const opts = folders.map((f) => ({ value: f.path, label: f.label }));
  if (want && !opts.some((o) => o.value === want)) opts.unshift({ value: want, label: want });
  sel.innerHTML = opts.length ? opts.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('') : '<option value="">「선택…」으로 폴더를 고르세요</option>';
  if (want) sel.value = want;
  $('task-mode').innerHTML = modeOptions(state.settings.permissionMode);
  fillRoles();
  $('task-dialog').showModal();
  $('task-prompt').focus();
}
$('new-task').onclick = () => openNewTask();
$('task-cancel').onclick = () => $('task-dialog').close();
$('task-pick').onclick = async () => {
  const p = await api.pickFolder();
  if (!p) return;
  const sel = $('task-folder');
  if (![...sel.options].some((o) => o.value === p)) sel.insertAdjacentHTML('afterbegin', `<option value="${esc(p)}">${esc(p)}</option>`);
  sel.value = p;
};
$('task-prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('task-form').requestSubmit(); }
});
$('task-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const opts = {
    cwd: $('task-folder').value,
    prompt: $('task-prompt').value,
    name: $('task-name').value,
    permissionMode: $('task-mode').value,
    model: $('task-model').value,
  };
  if (!opts.cwd) return toast('폴더를 골라 주세요', { kind: 'err' });
  $('task-submit').disabled = true;
  $('task-submit').textContent = '시작하는 중…';
  try {
    opts.attachments = await taskTray.prepare((m) => ($('task-submit').textContent = m));
    const teamId = $('task-team').value;
    const r = teamId
      ? await api.startTeam({ teamId, roleId: $('task-role').value, prompt: opts.prompt, attachments: opts.attachments, cwd: opts.cwd })
      : await api.newTask(opts);
    if (r.ok) { $('task-dialog').close(); $('task-prompt').value = ''; $('task-name').value = ''; taskTray.clear(); }
    showResult(r, null, opts.cwd);
  } finally {
    $('task-submit').disabled = false;
    $('task-submit').textContent = '시작 (⌘↵)';
  }
});

// ---------- 설정 ----------

async function loadSettings() {
  try { state.settings = await api.settings(); } catch { /* */ }
}
function renderSettingsDesc() {
  const m = MODES.find(([v]) => v === $('settings-mode').value);
  $('settings-mode-desc').textContent = m ? m[2] : '';
}
async function openSettings() {
  await loadSettings();
  try { const t = await api.teams(); state.teams = t.teams || state.teams; } catch { /* */ }
  $('settings-mode').innerHTML = modeOptions(state.settings.permissionMode);
  renderSettingsDesc();
  renderSettingsLists();
  $('settings-dialog').showModal();
}
/** 설정 화면의 역할별·세션별 목록 */
function renderSettingsLists() {
  const roleRows = state.teams.flatMap((t) => t.roles.map((r) => `<div class="set-row"><span>${esc(t.name)} · ${esc(r.name)}${r.id === t.leadRoleId ? '<small>팀장</small>' : ''}</span>
    <select data-role="${esc(t.id)}:${esc(r.id)}">${modeOptions(r.permissionMode || 'bypassPermissions')}</select></div>`));
  $('settings-roles').innerHTML = roleRows.join('') || '<div class="set-empty">팀이 아직 없어요</div>';
  // 떠 있거나 따로 정해 둔 세션만 — 끝난 세션은 세션 상세에서 고른다
  const overrides = state.settings.sessionModes || {};
  const list = state.sessions.filter((x) => (!x.hidden && x.status !== 'ended') || overrides[x.id]);
  $('settings-sessions').innerHTML = list.map((x) => `<div class="set-row"><span title="${esc(x.title)}">${esc(oneLine(x.title, 48))}<small>${esc(STATUS[x.status].label)}${x.permissionMode ? ` · 지금 ${esc(modeLabel(x.permissionMode))}` : ''}</small></span>
    <select data-session="${esc(x.id)}"><option value="">기본값 따르기</option>${MODES.map(([v, l]) => `<option value="${v}" ${overrides[x.id] === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>`).join('')
    || '<div class="set-empty">떠 있는 세션이 없어요. 끝난 세션은 세션 상세의 「권한」에서 고르세요</div>';
}
$('settings-roles').addEventListener('change', async (e) => {
  const sel = e.target.closest('[data-role]');
  if (!sel) return;
  const [teamId, roleId] = sel.dataset.role.split(':');
  const t = state.teams.find((x) => x.id === teamId);
  if (!t) return;
  const next = { ...t, roles: t.roles.map((r) => (r.id === roleId ? { ...r, permissionMode: sel.value } : r)) };
  const r = await api.saveTeam(next);
  if (!r.ok) return toast(r.message, { kind: 'err' });
  state.teams = state.teams.map((x) => (x.id === teamId ? r.team : x));
  toast(`「${t.name} · ${(t.roles.find((x) => x.id === roleId) || {}).name}」 역할은 「${modeLabel(sel.value)}」로 띄워요`);
});
$('settings-sessions').addEventListener('change', async (e) => {
  const sel = e.target.closest('[data-session]');
  if (!sel) return;
  const r = await api.setSessionMode(sel.dataset.session, sel.value || null);
  if (!r.ok) return toast(r.message, { kind: 'err' });
  state.settings = r.settings;
  const s = state.sessions.find((x) => x.id === sel.dataset.session);
  if (s) s.modeOverride = sel.value || null;
  toast(sel.value ? `이 세션은 「${modeLabel(sel.value)}」로 이어가요` : '이 세션은 기본 권한 모드를 따라요');
  if (state.selected === sel.dataset.session) refreshDetail(true);
});
$('open-settings').onclick = openSettings;
$('settings-mode').onchange = async (e) => {
  renderSettingsDesc();
  const r = await api.setDefaultMode(e.target.value);
  if (!r.ok) return toast(r.message, { kind: 'err' });
  state.settings = r.settings;
  toast(`기본 권한 모드를 「${modeLabel(e.target.value)}」로 바꿨어요`);
  if (state.selected) refreshDetail(true);
};

// ---------- 로그인 ----------

function renderAuth() {
  $('login-banner').hidden = state.loggedIn !== false;
}
async function checkAuth() {
  try { state.loggedIn = (await api.auth()).loggedIn; } catch { state.loggedIn = null; }
  renderAuth();
}
$('login-btn').onclick = () => openLogin();

// ---------- 이벤트 ----------

let restoredOnce = false;
function onSessions(list) {
  state.sessions = list || [];
  if (!restoredOnce) {
    restoredOnce = true;
    if (state.selected && state.sessions.some((x) => x.id === state.selected)) { renderFilters(); select(state.selected); return; }
    state.selected = null;
  }
  if (state.pendingSelect && state.sessions.some((s) => s.id === state.pendingSelect)) {
    const id = state.pendingSelect;
    state.pendingSelect = null;
    renderFilters();
    return select(id);
  }
  if (state.selected && !state.sessions.some((s) => s.id === state.selected)) select(null);
  renderFilters();
  renderList();
  if (state.selected) refreshDetail();
  else if (state.workspace) renderWorkspace();
  else renderOverview();
}

document.addEventListener('click', (e) => {
  const cx = e.target.closest('[data-close]');
  if (cx) {
    e.stopPropagation();
    const s = state.sessions.find((x) => x.id === cx.dataset.close);
    return closeSessions([cx.dataset.close], s ? `「${oneLine(s.title, 40)}」 세션을 닫았어요` : undefined);
  }
  const ux = e.target.closest('[data-unhide]');
  if (ux) { e.stopPropagation(); return reopenSessions([ux.dataset.unhide]); }
  if (e.target.closest('[data-close-ended]')) {
    const ids = closable().map((s) => s.id);
    return closeSessions(ids, `끝난 세션 ${ids.length}개를 닫았어요`);
  }
  if (e.target.closest('[data-hidden-toggle]')) {
    state.showHidden = !state.showHidden;
    state.filter = 'all';
    renderFilters();
    return renderList();
  }
  if (e.target.closest('[data-clear-filter]')) { state.filter = 'all'; state.showHidden = false; state.query = ''; $('search').value = ''; renderFilters(); return renderList(); }
  if (e.target.closest('[data-new-task]')) return openNewTask();
  if (e.target.closest('[data-ws-old]')) { state.wsShowOld = !state.wsShowOld; return renderWorkspace(); }
  if (e.target.closest('[data-old-toggle]')) { state.oldOpen = !state.oldOpen; return renderList(); }
  const fold = e.target.closest('[data-fold]');
  if (fold) { e.stopPropagation(); state.collapsed[fold.dataset.fold] = !state.collapsed[fold.dataset.fold]; return renderList(); }
  const wsOpen = e.target.closest('[data-workspace]');
  if (wsOpen) return openWorkspace(wsOpen.dataset.workspace);
  if (e.target.closest('[data-ws-close]')) { state.workspace = null; return showMain(); }
  const rs = e.target.closest('[data-role-start]');
  if (rs) { const [tid, rid] = rs.dataset.roleStart.split(':'); openNewTask(null, tid).then(() => { $('task-role').value = rid; }); return; }
  const lr = e.target.closest('[data-limits-refresh]');
  if (lr) { lr.disabled = true; lr.textContent = '확인 중…'; return api.refreshLimits().then((l) => { if (l) state.limits = l; paintLimits(); }); }
  const tn = e.target.closest('[data-team-new]');
  if (tn) return openTeamEditor(null);
  const te = e.target.closest('[data-team-edit]');
  if (te) return openTeamEditor(te.dataset.teamEdit);
  const tt = e.target.closest('[data-team-task]');
  if (tt) return openNewTask(null, tt.dataset.teamTask);
  const g = e.target.closest('[data-group]');
  if (g) {
    state.group = g.dataset.group;
    renderFilters();
    return renderList();
  }
  const f = e.target.closest('[data-filter]');
  if (f) {
    state.filter = f.dataset.filter;
    state.showHidden = false;
    renderFilters();
    renderList();
    if (f.classList.contains('tile')) select(null);
    return;
  }
  const item = e.target.closest('[data-id]');
  if (item) select(item.dataset.id);
});

$('search').addEventListener('input', (e) => {
  state.query = e.target.value;
  renderList();
});

function toBottom() {
  const w = $('timeline-wrap');
  w.scrollTop = w.scrollHeight;
  state.stick = true;
  $('to-latest').hidden = true;
}
// 따라가기를 멈추는 건 사람이 직접 스크롤할 때뿐 — 내용이 다시 그려지거나 패널이 열려 생기는 스크롤로는 멈추지 않는다
let userScrollAt = 0;
const markUserScroll = () => (userScrollAt = Date.now());
['wheel', 'mousedown', 'touchstart'].forEach((ev) => $('timeline-wrap').addEventListener(ev, markUserScroll, { passive: true }));
$('timeline-wrap').addEventListener('keydown', markUserScroll);
$('timeline-wrap').addEventListener('scroll', () => {
  const w = $('timeline-wrap');
  const atBottom = w.scrollHeight - w.scrollTop - w.clientHeight < 80;
  if (atBottom) state.stick = true;
  else if (Date.now() - userScrollAt < 800) state.stick = false;
  else if (state.stick) w.scrollTop = w.scrollHeight;
  $('to-latest').hidden = state.stick; // 위로 올려 읽는 동안만 보인다
});
$('to-latest').onclick = toBottom;
// 이미지·도구 묶음이 늦게 그려지거나 패널이 열려 높이가 바뀌어도, 따라가는 중이면 맨 아래를 지킨다
const keepBottom = () => {
  if (!state.stick || $('detail').hidden) return;
  const w = $('timeline-wrap');
  w.scrollTop = w.scrollHeight;
};
new ResizeObserver(keepBottom).observe($('timeline'));
new ResizeObserver(keepBottom).observe($('timeline-wrap'));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.activeElement && document.activeElement.closest('.term-host')) return; // 터미널 안의 Esc 는 세션으로
  if (e.key === 'Escape' && state.menu) return closeMenus();
  if (e.key === 'Escape' && state.editing) return cancelEdit();
  if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); openSettings(); return; }
  if (e.key === 'Escape' && !$('task-dialog').open && !$('team-dialog').open && !$('term-dialog').open && !$('settings-dialog').open) {
    if (state.selected) select(null);
    else if (state.workspace) { state.workspace = null; showMain(); }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'f') { e.preventDefault(); $('search').focus(); }
  if ((e.metaKey || e.ctrlKey) && e.key === 'n') { e.preventDefault(); openNewTask(); }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || (ae.tagName === 'INPUT' && ae.type !== 'search')) ) return;
    if ($('task-dialog').open || $('team-dialog').open) return;
    const items = visible();
    if (!items.length) return;
    const idx = items.findIndex((s) => s.id === state.selected);
    const next = e.key === 'ArrowDown' ? Math.min(items.length - 1, idx + 1) : Math.max(0, idx - 1);
    e.preventDefault();
    select(items[next].id);
    document.querySelector(`.card[data-id="${items[next].id}"]`)?.scrollIntoView({ block: 'nearest' });
  }
});

api.onSessions(onSessions);
api.onOpenSession((id) => select(id));
api.onNewTask(() => openNewTask());
checkAuth();
loadSettings();
loadTeams();
api.home().then((h) => (window.FORGE_HOME = h));
api.onLimits((l) => { state.limits = l; paintLimits(); });
api.onHotReloaded((v) => toast(`새 버전을 적용했어요 (${v})`));
$('search').value = state.query || '';
setInterval(checkAuth, 60000);
window.addEventListener('focus', checkAuth);
api.list().then(onSessions);
setInterval(() => { if (!state.selected) renderOverview(); }, 30000);
