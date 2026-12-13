// 요금제 한도 — 5시간·주간 사용 비율을 claude CLI 에 직접 묻는다.
//
// claude -p 를 stream-json 입력으로 띄우고 control_request { subtype: 'get_usage' } 하나만 보낸다.
// 모델을 부르지 않으므로 토큰을 쓰지 않고, 1~2초면 돌아온다. 응답을 받으면 바로 닫는다.
// --setting-sources '' 로 사용자 훅·설정을 건너뛰고, --no-session-persistence 로 기록을 남기지 않는다.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

const HOME = os.homedir();
const ENV = {
  ...process.env,
  PATH: [path.join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
};

/** 한도 하나 → { percent, used, remaining, resetsAt(ms), severity } — 모양이 다르면 null */
function pickWindow(w, fallbackSeverity) {
  if (!w || typeof w !== 'object') return null;
  const p = Number.isFinite(w.utilization_precise) ? w.utilization_precise
    : Number.isFinite(w.percent_precise) ? w.percent_precise
    : Number.isFinite(w.utilization) ? w.utilization
    : Number.isFinite(w.percent) ? w.percent : null;
  if (p == null) return null;
  const used = Math.min(100, Math.max(0, p));
  const at = w.resets_at ? Date.parse(w.resets_at) : NaN;
  return {
    used: Math.round(used * 10) / 10,
    remaining: Math.round((100 - used) * 10) / 10,
    resetsAt: Number.isFinite(at) ? at : null,
    severity: w.severity || fallbackSeverity || null,
    locked: w.locked_reason || null,
  };
}

/** get_usage 응답(response.response) → 화면에 쓸 모양 */
function parseUsage(r, now = Date.now()) {
  if (!r || typeof r !== 'object') return { ok: false, at: now, error: '응답이 비었어요' };
  const rl = r.rate_limits;
  if (!r.rate_limits_available || !rl) {
    return { ok: false, at: now, plan: r.subscription_type || null, error: '이 계정은 요금제 한도 정보가 없어요 (API 키 로그인일 수 있어요)' };
  }
  const meter = rl.meter || {};
  const sevOf = (used) => (meter.critical != null && used >= meter.critical ? 'critical' : meter.warning != null && used >= meter.warning ? 'warning' : 'normal');
  const limits = Array.isArray(rl.limits) ? rl.limits : [];
  const byKind = (k) => limits.find((l) => l && l.kind === k);
  const fiveHour = pickWindow(rl.five_hour) || pickWindow(byKind('session'));
  const weekly = pickWindow(rl.seven_day) || pickWindow(byKind('weekly_all'));
  for (const w of [fiveHour, weekly]) if (w && (!w.severity || w.severity === 'normal')) w.severity = sevOf(w.used);
  // 모델별 주간 한도 같은 추가 줄 (있을 때만)
  const extra = [];
  for (const l of limits) {
    if (!l || l.kind === 'session' || l.kind === 'weekly_all') continue;
    const w = pickWindow(l, null);
    if (w) extra.push({ kind: l.kind, label: l.scope || l.kind, ...w, severity: w.severity || sevOf(w.used) });
  }
  if (!fiveHour && !weekly) return { ok: false, at: now, plan: r.subscription_type || null, error: '한도 값을 읽지 못했어요' };
  return { ok: true, at: now, plan: r.subscription_type || null, fiveHour, weekly, extra, meter: { warning: meter.warning ?? 75, critical: meter.critical ?? 90 } };
}

/** CLI 에 get_usage 를 묻는다 — 늘 resolve 한다 (실패면 { ok:false, error }) */
function fetchLimits({ bin, timeout = 20000 } = {}) {
  if (!bin) {
    try { bin = require('./runner').findClaude(); } catch { bin = null; }
  }
  if (!bin || !fs.existsSync(bin)) return Promise.resolve({ ok: false, at: Date.now(), error: 'claude 명령을 찾지 못했어요' });
  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    let err = '';
    const p = spawn(bin, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--no-session-persistence'], {
      cwd: HOME, env: ENV, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { p.stdin.end(); } catch { /* */ }
      setTimeout(() => { try { p.kill(); } catch { /* */ } }, 1500);
      resolve(v);
    };
    const timer = setTimeout(() => finish({ ok: false, at: Date.now(), error: '시간 안에 답이 없었어요' }), timeout);
    p.on('error', (e) => finish({ ok: false, at: Date.now(), error: String(e.message || e) }));
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.type !== 'control_response' || !m.response || m.response.request_id !== 'forge-usage') continue;
        if (m.response.subtype !== 'success') finish({ ok: false, at: Date.now(), error: m.response.error || '요청이 거절됐어요' });
        else finish(parseUsage(m.response.response));
      }
    });
    p.on('exit', (code) => finish({ ok: false, at: Date.now(), error: `claude 가 답 없이 끝났어요 (code ${code}) ${err.trim().slice(-200)}`.trim() }));
    p.stdin.on('error', () => { /* 먼저 끝난 경우 */ });
    p.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'forge-usage', request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n');
  });
}

module.exports = { fetchLimits, parseUsage };
