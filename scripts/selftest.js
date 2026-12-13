// 실제 ~/.claude 를 읽어 목록·타임라인이 만들어지는지 본다
const { listSessions, timeline, cleanUserText } = require('../sessions');
const assert = require('assert');
assert.strictEqual(cleanUserText('<system-reminder>x</system-reminder>hi'), 'hi');
assert.strictEqual(cleanUserText('<bash-input>ls -a</bash-input>'), '$ ls -a');
const list = listSessions({ days: 30 });
console.log(`sessions: ${list.length}`);
for (const s of list.slice(0, 5)) console.log(` - [${s.status}] ${s.title} (${s.cwdShort}) user turns=${s.userTurns}`);
if (list[0]) {
  const t = timeline(list[0].id);
  console.log(`timeline: ${t.events.length} events, kinds=${[...new Set(t.events.map((e) => e.kind))].join(',')}`);
  assert.ok(t.events.length > 0);
}
const { queuedPromptOf, pendingQueue } = require('../sessions');
assert.strictEqual(queuedPromptOf({ type: 'attachment', attachment: { type: 'queued_command', prompt: '작업 중 말', commandMode: 'prompt' } }), '작업 중 말');
assert.strictEqual(queuedPromptOf({ type: 'user' }), null);
const q = pendingQueue([
  { type: 'queue-operation', operation: 'enqueue', content: 'a' },
  { type: 'queue-operation', operation: 'enqueue', content: 'b' },
  { type: 'queue-operation', operation: 'remove', content: 'a' },
]);
assert.deepStrictEqual(q.map((x) => x.text), ['b']);
console.log('selftest ok');

// ---------- 사용량 계산 ----------
{
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const U = require('../usage');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-usage-'));
  const dir = path.join(root, 'proj-a');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'sess-1.jsonl');
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const asst = (id, model, u, at = now) => JSON.stringify({ type: 'assistant', timestamp: iso(at), message: { id, model, usage: u } });
  const u1 = { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 1000, cache_read_input_tokens: 10000 };
  const u2 = { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 };
  // 같은 id 가 세 줄 — 한 번만 세야 한다. 사용자 줄·synthetic 줄은 세지 않는다
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    asst('m1', 'claude-opus-5-5', u1),
    asst('m1', 'claude-opus-5-5', u1),
    asst('m1', 'claude-opus-5-5', u1),
    asst('m2', 'claude-haiku-5-5', u2),
    asst('s1', '<synthetic>', u1),
  ].join('\n') + '\n');
  let s = U.sessionUsage(file);
  assert.deepStrictEqual(s.total, { input: 11, output: 102, cacheWrite: 1003, cacheRead: 10004, messages: 2 });
  assert.strictEqual(s.byModel['claude-opus-5-5'].output, 100);
  assert.strictEqual(s.byModel['claude-haiku-5-5'].messages, 1);
  assert.strictEqual(U.totalOf(s.total), 11 + 102 + 1003 + 10004);

  // 바뀌지 않은 파일은 다시 읽지 않는다
  const reads = U.stats.reads;
  const bytes = U.stats.bytes;
  U.sessionUsage(file);
  assert.strictEqual(U.stats.reads, reads, '바뀌지 않은 파일을 다시 읽었다');

  // 이어 쓰면 뒷부분만 읽는다 — 쓰는 중인 줄(개행 없음, 잘린 JSON)은 다음에 이어서
  const tail = asst('m3', 'claude-opus-5-5', u2, now - 86400000); // 어제
  const cut = Math.floor(tail.length / 2);
  fs.appendFileSync(file, tail.slice(0, cut));
  s = U.sessionUsage(file);
  assert.strictEqual(s.total.messages, 2, '잘린 줄을 셌다');
  const before = U.stats.bytes;
  fs.appendFileSync(file, tail.slice(cut) + '\n' + asst('m1', 'claude-opus-5-5', u1) + '\n');
  s = U.sessionUsage(file);
  assert.strictEqual(s.total.messages, 3);
  assert.strictEqual(s.total.output, 104, '이어 읽기에서 중복으로 셌다');
  assert.ok(U.stats.bytes - before < tail.length + 400, '처음부터 다시 읽었다');
  assert.ok(bytes > 0);

  // 한글 같은 여러 바이트 글자가 조각 경계에 걸려도 깨지지 않는다
  const f2 = path.join(dir, 'sess-2.jsonl');
  const ko = JSON.stringify({ type: 'assistant', timestamp: iso(now), message: { id: 'k1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '사용량 확인' }], usage: u2 } });
  const kb = Buffer.from(ko + '\n');
  const mid = kb.indexOf(Buffer.from('사')) + 1; // 글자 한가운데
  fs.writeFileSync(f2, kb.subarray(0, mid));
  U.sessionUsage(f2);
  fs.appendFileSync(f2, kb.subarray(mid));
  assert.strictEqual(U.sessionUsage(f2).total.messages, 1);

  // 파일이 줄면 처음부터 다시
  fs.writeFileSync(f2, asst('k2', 'claude-sonnet-5-5', u2) + '\n');
  assert.strictEqual(U.sessionUsage(f2).total.messages, 1);
  assert.strictEqual(U.sessionUsage(f2).total.input, 1);

  // 전체: 오늘·7일·모델별·순위
  const o = U.overview({ dir: root, now });
  assert.strictEqual(o.today.messages, 3); // m1, m2, k2
  assert.strictEqual(o.week.messages, 4); // + 어제 m3
  assert.strictEqual(o.today.output, 100 + 2 + 2);
  assert.strictEqual(o.week.output, 100 + 2 + 2 + 2);
  assert.strictEqual(o.byModel['claude-opus-5-5'].messages, 2);
  assert.strictEqual(o.todayByModel['claude-opus-5-5'].messages, 1);
  assert.deepStrictEqual(o.ranking.map((r) => r.id), ['sess-1', 'sess-2']);
  assert.strictEqual(o.daily[U.dayKey(now - 86400000)].messages, 1);
  fs.rmSync(root, { recursive: true, force: true });

  // 실제 기록으로 한 번 — 오류 없이 돌고 시간 재기
  const t0 = Date.now();
  const real = U.overview();
  const t1 = Date.now();
  U.overview();
  const t2 = Date.now();
  console.log(`usage: 7일 ${U.totalOf(real.week).toLocaleString()} 토큰, 세션 ${Object.keys(real.sessions).length}개, 처음 ${t1 - t0}ms · 다시 ${t2 - t1}ms`);
  console.log('usage selftest ok');
}

// ---------- 복사본(fork) 묶기 ----------
// --bg --resume 이 새 sessionId 로 복사본을 만들어도 목록에는 원래 세션 하나만 보여야 한다
{
  const { lineageOf } = require('../sessions');
  assert.deepStrictEqual(lineageOf(null, 'x'), []);
  assert.deepStrictEqual(lineageOf({ sessions: [{ via: 'launch', id: 'L', started: 'x' }] }, 'x'), []);
  assert.deepStrictEqual(lineageOf({ sessions: [
    { via: 'launch', id: 'L', started: 'A' }, { via: 'fork', id: 'A' },
    { via: 'launch', id: 'L', started: 'B' }, { via: 'fork', id: 'B' },
    { via: 'launch', id: 'L', started: 'C' },
  ] }, 'C'), ['A', 'B']);

  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fork-'));
  const dir = path.join(root, 'projects', 'proj');
  fs.mkdirSync(dir, { recursive: true });
  const A = 'aaaaaaaa-0000-0000-0000-000000000000';
  const B = 'bbbbbbbb-0000-0000-0000-000000000000';
  const C = 'cccccccc-0000-0000-0000-000000000000';
  const t = (min) => new Date(Date.now() - (60 - min) * 60000).toISOString();
  const user = (sid, text, min) => ({ type: 'user', sessionId: sid, cwd: '/tmp', timestamp: t(min), message: { content: text } });
  const said = (sid, text, min) => ({ type: 'assistant', sessionId: sid, timestamp: t(min), message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
  const derived = (sid, chain) => ({ type: 'derived-from', v: 1, sessionId: sid, sessions: chain });
  const write = (id, recs) => fs.writeFileSync(path.join(dir, id + '.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  write(A, [derived(A, [{ via: 'launch', id: null, started: A }]), user(A, '첫 지시', 1), said(A, '첫 답', 2)]);
  write(B, [derived(B, [{ via: 'fork', id: A }, { via: 'launch', id: 'L', started: B }]), user(B, '첫 지시', 1), said(B, '첫 답', 2), user(B, '두 번째', 10), said(B, '두 번째 답', 11)]);
  write(C, [derived(C, [{ via: 'fork', id: A }, { via: 'launch', id: 'L', started: B }, { via: 'fork', id: B }, { via: 'launch', id: 'L', started: C }]),
    user(C, '첫 지시', 1), said(C, '첫 답', 2), user(C, '두 번째', 10), said(C, '두 번째 답', 11), user(C, '세 번째', 20), said(C, '세 번째 답', 21)]);
  const D = 'dddddddd-0000-0000-0000-000000000000'; // 상관없는 세션은 따로
  write(D, [user(D, '다른 일', 5), said(D, '다른 답', 6)]);
  const code = `const S=require(${JSON.stringify(path.join(__dirname, '../sessions'))});const l=S.listSessions({days:1});
    console.log(JSON.stringify({l:l.map(s=>({id:s.id,resumeId:s.resumeId,copies:s.copies,lastText:s.lastText,firstPrompt:s.firstPrompt})),
    t:S.timeline(${JSON.stringify(A)}).events.map(e=>e.text)}))`;
  const r = JSON.parse(execFileSync(process.execPath, ['-e', code], { env: { ...process.env, FORGE_CLAUDE_DIR: root } }).toString());
  fs.rmSync(root, { recursive: true, force: true });
  assert.strictEqual(r.l.length, 2, '복사본이 따로 보인다: ' + JSON.stringify(r.l));
  const g = r.l.find((s) => s.id === A);
  assert.ok(g, '원래 세션 ID 로 묶이지 않았다');
  assert.strictEqual(g.resumeId, C, '가장 최근 복사본을 이어 가야 한다');
  assert.deepStrictEqual([...g.copies].sort(), [A, B, C]);
  assert.strictEqual(g.lastText, '세 번째 답');
  assert.strictEqual(r.t[r.t.length - 1], '세 번째 답', '타임라인이 최근 복사본을 보여야 한다');
  assert.ok(r.l.find((s) => s.id === D && s.resumeId === D && s.copies.length === 1));
  console.log('fork selftest ok');
}

// ---------- 이전 메시지 수정(분기) · 되돌리기 ----------
{
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const S = require('../sessions');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rewind-'));
  const sid = 'aaaaaaaa-0000-0000-0000-000000000001';
  const file = path.join(dir, `${sid}.jsonl`);
  const L = (o) => JSON.stringify({ sessionId: sid, ...o });
  const lines = [
    L({ type: 'session-owner' }),
    L({ type: 'queue-operation', operation: 'enqueue' }),
    L({ type: 'queue-operation', operation: 'dequeue' }),
    L({ type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: '첫 말' } }),
    L({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'text', text: '첫 답' }] } }),
    L({ type: 'queue-operation', operation: 'enqueue' }),
    L({ type: 'queue-operation', operation: 'dequeue' }),
    L({ type: 'user', uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: '둘째 말' } }),
    L({ type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }),
    L({ type: 'user', uuid: 'r1', parentUuid: 'a2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
    L({ type: 'assistant', uuid: 'a3', parentUuid: 'r1', message: { content: [{ type: 'text', text: '둘째 답' }] } }),
    L({ type: 'user', uuid: 'u3', parentUuid: 'a3', message: { role: 'user', content: '셋째 말' } }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');
  // 기준점: 사람이 보낸 말만, 대기열 기록까지 함께 자른다
  assert.strictEqual(S.cutIndex(lines, 'u2'), 5);
  assert.strictEqual(S.cutIndex(lines, 'r1'), -1, '도구 결과는 기준점이 아니다');
  assert.strictEqual(S.cutIndex(lines, 'a1'), -1, 'Claude 말은 기준점이 아니다');
  assert.strictEqual(S.cutIndex(lines, 'nope'), -1);

  // 분기: 둘째 말 앞까지 새 ID 로, 원본은 그대로
  const nid = 'bbbbbbbb-0000-0000-0000-000000000002';
  const f = S.forkTranscript(file, 'u2', nid, { title: '시험 (수정)' });
  assert.ok(f.ok && !f.empty);
  const forked = fs.readFileSync(f.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(forked.filter((r) => r.uuid).map((r) => r.uuid), ['u1', 'a1']);
  assert.ok(forked.every((r) => r.sessionId === nid), '세션 ID 를 모두 바꿔야 한다');
  assert.strictEqual(forked[forked.length - 1].customTitle, '시험 (수정)');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), lines.join('\n') + '\n', '원본이 바뀌었다');
  // 첫 말을 고치면 이어 갈 대화가 없다
  assert.ok(S.forkTranscript(file, 'u1', 'cccccccc-0000-0000-0000-000000000003').empty);
  assert.ok(!fs.existsSync(path.join(dir, 'cccccccc-0000-0000-0000-000000000003.jsonl')));
  // 같은 ID 로 다시 만들지 않는다
  assert.strictEqual(S.forkTranscript(file, 'u2', nid).ok, false);

  // 되돌리기: 셋째 말부터 지우기 → 둘째 말·도구·답은 남는다
  let t = S.truncateTranscript(file, 'u3');
  assert.ok(t.ok && t.removedTurns === 1 && !t.empty);
  assert.deepStrictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).uuid).filter(Boolean), ['u1', 'a1', 'u2', 'a2', 'r1', 'a3']);
  // 둘째 말부터 → 첫 말과 답만
  t = S.truncateTranscript(file, 'u2');
  assert.ok(t.ok && t.removedTurns === 1);
  assert.deepStrictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).uuid).filter(Boolean), ['u1', 'a1']);
  // 첫 말부터 → 대화가 하나도 안 남는다
  t = S.truncateTranscript(file, 'u1');
  assert.ok(t.ok && t.empty);
  assert.strictEqual(S.truncateTranscript(file, 'u1').ok, false, '이미 지운 말');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('rewind selftest ok');
}

// ---------- 요금제 한도 (get_usage) ----------
{
  const { parseUsage } = require('../limits');
  const now = Date.parse('2026-12-12T14:00:00Z');
  const sample = {
    subscription_type: 'pro',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 23, utilization_precise: 22.6, resets_at: '2026-12-12T18:40:00.446176+00:00', locked_reason: null },
      seven_day: { utilization: 80, utilization_precise: 80.4, resets_at: '2026-12-17T06:00:00+00:00', locked_reason: null },
      limits: [
        { kind: 'session', percent: 23, severity: 'normal', resets_at: '2026-12-12T18:40:00+00:00', percent_precise: 22.6 },
        { kind: 'weekly_all', percent: 80, severity: 'normal', resets_at: '2026-12-17T06:00:00+00:00', percent_precise: 80.4 },
        { kind: 'weekly_opus', scope: 'Opus', percent: 95, severity: 'critical', resets_at: '2026-12-17T06:00:00+00:00' },
      ],
      meter: { show_from: 70, warning: 75, critical: 90 },
    },
  };
  const r = parseUsage(sample, now);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.plan, 'pro');
  assert.strictEqual(r.fiveHour.used, 22.6);
  assert.strictEqual(r.fiveHour.remaining, 77.4);
  assert.strictEqual(r.fiveHour.resetsAt, Date.parse('2026-12-12T18:40:00.446Z'));
  assert.strictEqual(r.fiveHour.severity, 'normal');
  assert.strictEqual(r.weekly.severity, 'warning', '75% 넘으면 경고');
  assert.strictEqual(r.extra.length, 1);
  assert.strictEqual(r.extra[0].label, 'Opus');
  assert.strictEqual(r.extra[0].severity, 'critical');
  // five_hour 가 없으면 limits 배열로 대신한다
  const r2 = parseUsage({ ...sample, rate_limits: { ...sample.rate_limits, five_hour: null, seven_day: null } }, now);
  assert.strictEqual(r2.fiveHour.used, 22.6);
  assert.strictEqual(r2.weekly.used, 80.4);
  // API 키 로그인처럼 한도가 없는 계정
  assert.strictEqual(parseUsage({ rate_limits_available: false, rate_limits: null }, now).ok, false);
  assert.strictEqual(parseUsage(null, now).ok, false);
  console.log('limits selftest ok');
}

// ---------- 바깥 터미널 앱으로 떠넘기지 않는다 ----------
{
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..');
  const files = ['main.js', 'preload.js', 'runner.js', 'sessions.js', 'teams.js', 'cli.js', 'terminal.js', 'renderer/app.js', 'renderer/terminal.js', 'renderer/index.html', 'scripts/install-app.sh', 'scripts/deploy.sh'];
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!/osascript|Terminal\.app|tell application "Terminal"|터미널에서 (열기|열어|로그인|신뢰)/.test(src), `${f} 에 바깥 터미널 경로가 남아 있어요`);
  }
  const runner = require('../runner');
  if (runner.findClaude()) {
    const a = runner.terminalSpec({ kind: 'attach', shortId: 'abc12345' });
    assert.deepStrictEqual(a.args, ['attach', 'abc12345']);
    assert.deepStrictEqual(runner.terminalSpec({ kind: 'login' }).args, ['auth', 'login']);
    assert.strictEqual(runner.terminalSpec({ kind: 'trust', cwd: root }).cwd, root);
    assert.strictEqual(runner.terminalSpec({ kind: 'attach', shortId: 'x; rm -rf /' }).ok, false);
    assert.strictEqual(runner.terminalSpec({ kind: 'shell' }).ok, false);
  }
  console.log('terminal ok');
}

// ---------- 권한 모드 설정 ----------
{
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-settings-'));
  const prev = process.env.FORGE_DATA_DIR;
  process.env.FORGE_DATA_DIR = dir;
  delete require.cache[require.resolve('../runner')];
  const R = require('../runner');
  assert.strictEqual(R.getSettings().permissionMode, 'bypassPermissions'); // 처음 기본값
  assert.strictEqual(R.modeFor('s1'), 'bypassPermissions');
  R.setSessionMode('s1', 'plan');
  assert.strictEqual(R.modeFor('s1'), 'plan');
  assert.strictEqual(R.modeFor('s2'), 'bypassPermissions');
  R.setDefaultMode('acceptEdits');
  assert.strictEqual(R.modeFor('s2'), 'acceptEdits');
  assert.strictEqual(R.modeFor('s1'), 'plan');
  R.setSessionMode('s1', null);
  assert.strictEqual(R.modeFor('s1'), 'acceptEdits');
  assert.throws(() => R.setDefaultMode('nope'));
  if (prev === undefined) delete process.env.FORGE_DATA_DIR; else process.env.FORGE_DATA_DIR = prev;
  delete require.cache[require.resolve('../runner')];
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('settings selftest ok');
}

// ---------- 닫기(숨기기) ----------
// 따로 만든 ~/.claude·데이터 폴더로 자식 프로세스에서 돌린다 (모듈이 경로를 처음 불릴 때 정하므로)
{
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-hide-'));
  const claude = path.join(root, 'claude');
  const data = path.join(root, 'data');
  const proj = path.join(claude, 'projects', 'p');
  fs.mkdirSync(proj, { recursive: true });
  const iso = (ms) => new Date(ms).toISOString();
  const t0 = Date.now() - 3600000;
  const line = (type, text, at) => JSON.stringify({ type, timestamp: iso(at), cwd: '/tmp', message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }], stop_reason: 'end_turn' } });
  fs.writeFileSync(path.join(proj, 'aaa.jsonl'), [line('user', '첫 지시', t0), line('assistant', '했어요', t0 + 1000)].join('\n') + '\n');
  fs.writeFileSync(path.join(proj, 'bbb.jsonl'), [line('user', '다른 일', t0), line('assistant', '네', t0 + 2000)].join('\n') + '\n');
  const script = `
    const S = require(${JSON.stringify(path.resolve(__dirname, '../sessions.js'))});
    const fs = require('fs');
    const assert = require('assert');
    const vis = () => S.listSessions({ days: 7 }).filter((s) => !s.hidden).map((s) => s.id).sort();
    assert.deepStrictEqual(vis(), ['aaa', 'bbb']);
    S.hideSessions(['aaa']);
    assert.deepStrictEqual(vis(), ['bbb'], '닫은 세션이 보인다');
    const file = S.hiddenFile();
    assert.ok(file.startsWith(${JSON.stringify(data)}), '데이터 폴더 밖에 저장했다: ' + file);
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).hidden.aaa, '저장 안 됨');
    // 기록 파일은 그대로
    assert.ok(fs.existsSync(${JSON.stringify(path.join(proj, 'aaa.jsonl'))}));
    // 활동 없는 줄(제목 등)이 붙어도 닫힌 채
    fs.appendFileSync(${JSON.stringify(path.join(proj, 'aaa.jsonl'))}, JSON.stringify({ type: 'custom-title', customTitle: '새 이름', timestamp: new Date().toISOString() }) + '\\n');
    assert.deepStrictEqual(vis(), ['bbb'], '활동이 아닌 줄로 다시 보였다');
    // 새 활동이 생기면 다시 보이고 숨김 목록에서도 빠진다
    fs.appendFileSync(${JSON.stringify(path.join(proj, 'aaa.jsonl'))}, ${JSON.stringify(line('user', '다시 일', Date.now()))} + '\\n');
    assert.deepStrictEqual(vis(), ['aaa', 'bbb'], '새 활동인데 숨어 있다');
    assert.ok(!JSON.parse(fs.readFileSync(file, 'utf8')).hidden.aaa, '다시 보인 세션이 숨김 목록에 남았다');
    // 여러 개 닫고 되돌리기
    S.hideSessions(['aaa', 'bbb']);
    assert.deepStrictEqual(vis(), []);
    S.unhideSessions(['bbb']);
    assert.deepStrictEqual(vis(), ['bbb']);
    // 복사본(fork)으로 이어진 세션: 목록 ID(원래 ID)로 닫고, 복사본에 새 활동이 생기면 다시 보인다
    S.hideSessions(['aaa']);
    assert.deepStrictEqual(vis(), ['bbb']);
    fs.writeFileSync(${JSON.stringify(path.join(proj, 'aaa2.jsonl'))}, [
      JSON.stringify({ type: 'derived-from', v: 1, sessionId: 'aaa2', sessions: [{ via: 'fork', id: 'aaa' }, { via: 'launch', id: 'L', started: 'aaa2' }] }),
      ${JSON.stringify(line('user', '복사본에서 이어 감', Date.now() + 5000))},
    ].join('\\n') + '\\n');
    assert.deepStrictEqual(vis(), ['aaa', 'bbb'], '복사본의 새 활동인데 숨어 있다');
    console.log('hide selftest ok');
  `;
  const out = execFileSync(process.execPath, ['-e', script], { env: { ...process.env, FORGE_CLAUDE_DIR: claude, FORGE_DATA_DIR: data }, encoding: 'utf8' });
  process.stdout.write(out);
  fs.rmSync(root, { recursive: true, force: true });
}
