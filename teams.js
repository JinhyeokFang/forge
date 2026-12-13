// 팀 — 세션을 팀·역할로 묶고, 역할별 지침으로 백그라운드 세션을 띄운다.
//
// 저장 위치: ~/.forge (FORGE_DATA_DIR 로 바꿀 수 있음)
//   teams.json   { teams: [{ id, name, color, cwd, description, leadRoleId, roles: [{ id, name, instructions, permissionMode, model }] }] }
//   members.json { bySession: { <sessionId>: { teamId, roleId } }, pending: [{ shortId, teamId, roleId, at }] }
//   bin/forge-team 팀장 세션이 팀원을 띄울 때 쓰는 명령
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DATA = process.env.FORGE_DATA_DIR || path.join(os.homedir(), '.forge');
const TEAMS = path.join(DATA, 'teams.json');
const MEMBERS = path.join(DATA, 'members.json');
const BIN_DIR = path.join(DATA, 'bin');
const TEAM_CLI = path.join(BIN_DIR, 'forge-team');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
const newId = () => crypto.randomBytes(4).toString('hex');

// ---------- 팀 ----------

function listTeams() {
  return readJson(TEAMS, { teams: [] }).teams;
}
function getTeam(id) {
  return listTeams().find((t) => t.id === id) || null;
}

function saveTeam(input) {
  const data = readJson(TEAMS, { teams: [] });
  const roles = (input.roles || [])
    .filter((r) => r && String(r.name || '').trim())
    .map((r) => ({
      id: r.id || newId(),
      name: String(r.name).trim(),
      instructions: String(r.instructions || '').trim(),
      permissionMode: r.permissionMode || 'bypassPermissions',
      model: r.model || 'default',
    }));
  if (!String(input.name || '').trim()) throw new Error('팀 이름을 적어 주세요');
  if (!roles.length) throw new Error('역할을 하나 이상 넣어 주세요');
  const team = {
    id: input.id || newId(),
    name: String(input.name).trim(),
    color: input.color || '#5b5bd6',
    cwd: input.cwd || '',
    description: String(input.description || '').trim(),
    roles,
    leadRoleId: roles.some((r) => r.id === input.leadRoleId) ? input.leadRoleId : roles[0].id,
  };
  const i = data.teams.findIndex((t) => t.id === team.id);
  if (i >= 0) data.teams[i] = team;
  else data.teams.push(team);
  writeJson(TEAMS, data);
  return team;
}

function deleteTeam(id) {
  const data = readJson(TEAMS, { teams: [] });
  data.teams = data.teams.filter((t) => t.id !== id);
  writeJson(TEAMS, data);
  const m = readJson(MEMBERS, { bySession: {}, pending: [] });
  for (const [sid, v] of Object.entries(m.bySession)) if (v.teamId === id) delete m.bySession[sid];
  m.pending = (m.pending || []).filter((p) => p.teamId !== id);
  writeJson(MEMBERS, m);
}

/** 처음 쓸 때 고를 수 있는 틀 */
const PRESETS = {
  dev: {
    name: '개발팀',
    color: '#2f9e6e',
    description: '기능을 만들고 검토하고 확인하는 팀',
    roles: [
      { name: '팀장', permissionMode: 'bypassPermissions', model: 'default', instructions: '일을 쪼개 팀원에게 맡기고, 결과를 모아 확인한 뒤 사용자에게 보고한다. 직접 큰 구현을 하지 않는다.' },
      { name: '개발자', permissionMode: 'bypassPermissions', model: 'default', instructions: '맡은 일을 구현하고 테스트를 돌린다. 끝나면 바꾼 파일과 확인한 방법을 짧게 정리한다.' },
      { name: '리뷰어', permissionMode: 'bypassPermissions', model: 'default', instructions: '코드를 고치지 않고 읽기만 한다. 버그, 빠진 처리, 더 단순한 방법을 찾아 근거와 함께 알린다.' },
      { name: 'QA', permissionMode: 'bypassPermissions', model: 'default', instructions: '실제로 실행해 보고 사용자 입장에서 확인한다. 재현 단계와 결과를 남긴다.' },
    ],
  },
  research: {
    name: '조사팀',
    color: '#5b8def',
    description: '여러 갈래로 조사하고 하나로 정리하는 팀',
    roles: [
      { name: '팀장', permissionMode: 'bypassPermissions', model: 'default', instructions: '조사 질문을 나눠 조사원에게 맡기고, 결과를 하나의 결론으로 정리한다.' },
      { name: '조사원', permissionMode: 'bypassPermissions', model: 'default', instructions: '맡은 질문만 깊게 조사한다. 출처와 확신 정도를 함께 적는다.' },
    ],
  },
};

function renameTeam(id, name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('팀 이름을 비울 수 없어요');
  const data = readJson(TEAMS, { teams: [] });
  const t = data.teams.find((x) => x.id === id);
  if (!t) throw new Error('팀을 찾지 못했어요');
  t.name = n;
  writeJson(TEAMS, data);
  return t;
}
function renameRole(teamId, roleId, name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('역할 이름을 비울 수 없어요');
  const data = readJson(TEAMS, { teams: [] });
  const t = data.teams.find((x) => x.id === teamId);
  const r = t && t.roles.find((x) => x.id === roleId);
  if (!r) throw new Error('역할을 찾지 못했어요');
  if (t.roles.some((x) => x.id !== roleId && x.name === n)) throw new Error('같은 이름의 역할이 이미 있어요');
  r.name = n;
  writeJson(TEAMS, data);
  return t;
}

// ---------- 소속 ----------

function members() {
  const m = readJson(MEMBERS, { bySession: {}, pending: [] });
  m.pending = m.pending || [];
  m.names = m.names || {};
  return m;
}
/** 세션(팀원) 이름 — Forge 안에서만. 비우면 원래 이름 */
function setSessionName(sessionId, name) {
  const m = members();
  const n = String(name || '').trim();
  if (n) m.names[sessionId] = n;
  else delete m.names[sessionId];
  writeJson(MEMBERS, m);
}
function assign(sessionId, teamId, roleId) {
  const m = members();
  if (!teamId) delete m.bySession[sessionId];
  else m.bySession[sessionId] = { teamId, roleId: roleId || null };
  writeJson(MEMBERS, m);
}
function addPending(shortId, teamId, roleId) {
  if (!shortId) return;
  const m = members();
  m.pending.push({ shortId, teamId, roleId, at: Date.now() });
  writeJson(MEMBERS, m);
}
/** claude --bg 가 준 짧은 ID 를 agents 목록의 sessionId 로 바꿔 소속을 확정한다 */
function resolvePending(agents) {
  const m = members();
  if (!m.pending.length) return m;
  let changed = false;
  const keep = [];
  for (const p of m.pending) {
    const a = agents.find((x) => x.id === p.shortId);
    if (a && a.sessionId) { m.bySession[a.sessionId] = { teamId: p.teamId, roleId: p.roleId }; changed = true; }
    else if (Date.now() - p.at < 10 * 60 * 1000) keep.push(p);
    else changed = true;
  }
  if (changed) { m.pending = keep; writeJson(MEMBERS, m); }
  return m;
}

// ---------- 역할로 띄우기 ----------

function systemPromptFor(team, role) {
  const isLead = role.id === team.leadRoleId;
  const lines = [
    `# 팀 정보 (Forge)`,
    `너는 「${team.name}」 팀의 「${role.name}」 역할이다.`,
    team.description ? `팀이 하는 일: ${team.description}` : '',
    role.instructions ? `\n## 역할 지침\n${role.instructions}` : '',
    `\n## 팀 구성\n${team.roles.map((r) => `- ${r.name}${r.id === team.leadRoleId ? ' (팀장)' : ''}${r.instructions ? `: ${r.instructions.split('\n')[0]}` : ''}`).join('\n')}`,
  ];
  if (isLead) {
    lines.push(
      `\n## 팀원에게 일 맡기기`,
      `다음 명령으로 팀원 세션을 백그라운드에서 띄우고 살핀다. 팀원은 각자 따로 돌고, 결과는 대화 기록으로 확인한다.`,
      '```',
      `${TEAM_CLI} --team ${team.id} assign "<역할 이름>" "<맡길 일: 배경·완료 조건까지 구체적으로>"`,
      `${TEAM_CLI} --team ${team.id} status            # 팀원 세션 상태와 마지막 말`,
      `${TEAM_CLI} --team ${team.id} read <세션ID앞8자리>  # 그 팀원의 최근 대화`,
      '```',
      `- 한 팀원에게 한 가지 일을 맡긴다. 서로 같은 파일을 고치지 않게 나눈다.`,
      `- 맡긴 뒤에는 status 로 끝났는지 보고, 끝나면 read 로 결과를 읽어 확인한다.`,
      `- 모두 끝나면 무엇을 누가 했는지, 남은 일이 있는지 사용자에게 정리해 보고한다.`,
    );
  } else {
    lines.push(`\n끝나면 무엇을 했고 어떻게 확인했는지, 남은 문제는 무엇인지 마지막에 짧게 정리한다. 팀장이 그 정리를 읽는다.`);
  }
  return lines.filter(Boolean).join('\n');
}

/** runner.newTask 에 넘길 옵션을 만든다 */
function taskOptions(teamId, roleId, prompt, extra = {}) {
  const team = getTeam(teamId);
  if (!team) throw new Error('팀을 찾지 못했어요');
  const role = team.roles.find((r) => r.id === roleId || r.name === roleId) || team.roles.find((r) => r.id === team.leadRoleId);
  const isLead = role.id === team.leadRoleId;
  return {
    team,
    role,
    opts: {
      cwd: extra.cwd || team.cwd,
      prompt,
      name: extra.name || `${team.name}·${role.name}`,
      permissionMode: role.permissionMode,
      model: role.model,
      appendSystemPrompt: systemPromptFor(team, role),
      allowedTools: isLead ? [`Bash(${TEAM_CLI}:*)`, `Bash(${TEAM_CLI} *)`] : [],
      addDirs: extra.addDirs || [],
    },
  };
}

// ---------- forge-team 명령 설치 ----------

/** 팀장 세션이 부르는 명령. Forge 앱 안의 Electron 을 Node 로 돌려 cli.js 를 실행한다 */
function installCli(execPath, cliJs) {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const script = `#!/bin/sh\n# Forge 가 만든 파일 — 앱이 켜질 때 다시 쓴다\nELECTRON_RUN_AS_NODE=1 exec ${q(execPath)} ${q(cliJs)} "$@"\n`;
  let cur = '';
  try { cur = fs.readFileSync(TEAM_CLI, 'utf8'); } catch { /* 없음 */ }
  if (cur !== script) fs.writeFileSync(TEAM_CLI, script, { mode: 0o755 });
  fs.chmodSync(TEAM_CLI, 0o755);
  return TEAM_CLI;
}

module.exports = {
  DATA, TEAM_CLI, PRESETS,
  listTeams, getTeam, saveTeam, deleteTeam, renameTeam, renameRole,
  members, assign, setSessionName, addPending, resolvePending,
  taskOptions, systemPromptFor, installCli,
};
