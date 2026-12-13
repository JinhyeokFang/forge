// forge-team — 팀장 세션이 팀원을 띄우고 살피는 명령
//   forge-team --team <팀ID> roles
//   forge-team --team <팀ID> assign "<역할>" "<맡길 일>"
//   forge-team --team <팀ID> status
//   forge-team --team <팀ID> read <세션ID 앞부분>
const teams = require('./teams');
const runner = require('./runner');
const { listSessions, timeline } = require('./sessions');

function usage(msg) {
  if (msg) console.error(msg);
  console.error('사용법: forge-team --team <팀ID> roles | assign "<역할>" "<맡길 일>" | status | read <세션ID>');
  process.exit(2);
}

async function main() {
  const argv = process.argv.slice(2);
  const ti = argv.indexOf('--team');
  if (ti < 0 || !argv[ti + 1]) usage('--team 이 필요해요');
  const teamId = argv[ti + 1];
  argv.splice(ti, 2);
  const team = teams.getTeam(teamId);
  if (!team) usage(`팀 ${teamId} 을 찾지 못했어요`);
  const [cmd, ...rest] = argv;

  if (cmd === 'roles') {
    for (const r of team.roles) console.log(`- ${r.name}${r.id === team.leadRoleId ? ' (팀장)' : ''}: ${r.instructions || ''}`);
    return;
  }

  if (cmd === 'assign') {
    const [roleName, ...words] = rest;
    const task = words.join(' ').trim();
    if (!roleName || !task) usage('역할과 맡길 일을 적어 주세요');
    const role = team.roles.find((r) => r.name === roleName || r.id === roleName);
    if (!role) usage(`역할 「${roleName}」이 없어요. 있는 역할: ${team.roles.map((r) => r.name).join(', ')}`);
    if (role.id === team.leadRoleId) usage('팀장 역할에는 맡길 수 없어요');
    const { opts } = teams.taskOptions(team.id, role.id, task);
    const r = await runner.newTask(opts);
    if (!r.ok) { console.error(`실패: ${r.message}`); process.exit(1); }
    teams.addPending(r.shortId, team.id, role.id);
    console.log(`「${role.name}」에게 맡겼어요. 세션 ${r.shortId} — 'status' 로 진행을 보고 'read ${r.shortId}' 로 결과를 읽으세요.`);
    return;
  }

  const agents = await runner.agents();
  const m = teams.resolvePending(agents);
  const byShort = new Map(agents.map((a) => [a.sessionId, a]));
  const roleName = (id) => (team.roles.find((r) => r.id === id) || {}).name || '?';
  const mine = listSessions({ days: 30 }).filter((s) => m.bySession[s.id] && m.bySession[s.id].teamId === team.id);

  if (cmd === 'status') {
    if (!mine.length) { console.log('팀원 세션이 아직 없어요.'); return; }
    for (const s of mine) {
      const a = byShort.get(s.id);
      const st = a && a.state === 'blocked' ? '입력 필요' : a && a.status === 'busy' ? '작업 중' : s.status === 'ended' || !a ? '끝남' : '대기(일을 마침)';
      console.log(`[${st}] ${roleName(m.bySession[s.id].roleId)} · ${s.id.slice(0, 8)} · ${s.title}`);
      if (s.lastText) console.log(`    마지막 말: ${s.lastText.replace(/\s+/g, ' ').slice(0, 200)}`);
    }
    return;
  }

  if (cmd === 'read') {
    const id = rest[0];
    if (!id) usage('세션 ID 를 적어 주세요');
    const s = mine.find((x) => x.id.startsWith(id)) || listSessions({ days: 30 }).find((x) => x.id.startsWith(id));
    if (!s) usage(`세션 ${id} 을 찾지 못했어요`);
    const { events } = timeline(s.id, { limit: 40 });
    for (const e of events) {
      if (e.kind === 'user') console.log(`\n[지시] ${e.text}`);
      else if (e.kind === 'assistant') console.log(`\n[답] ${e.text}`);
      else if (e.kind === 'tool') console.log(`  · ${e.name} ${e.text}${e.error ? ' (오류)' : ''}`);
    }
    return;
  }

  usage(cmd ? `모르는 명령: ${cmd}` : '');
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
