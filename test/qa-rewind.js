// 스모크에서 실행: 이전 메시지 수정·재전송, 여기부터 지우기, 기록 전체 지우기를 실제로 해 본다
// FORGE_QA_STEP=edit|send|rewind|trash, FORGE_QA_SID=<세션 ID>, FORGE_QA_TEXT=<고칠 말>, FORGE_QA_NTH=<몇 번째 사용자 말(0부터)>
(async () => {
  const log = (...a) => console.log('[QA]', ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const P = window.__QA;
  window.confirm = (m) => { log('확인 창:', m.split('\n')[0]); return true; };
  const waitFor = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(200); } return null; };
  const card = await waitFor(() => document.querySelector(`.card[data-id="${P.sid}"]`));
  if (!card) return log('세션 카드를 못 찾음', P.sid);
  card.click();
  const users = await waitFor(() => { const u = [...document.querySelectorAll('#timeline li.ev.user[data-uuid]')]; return u.length ? u : null; });
  log('수정 가능한 사용자 말', users ? users.length : 0, '개 ·', (users || []).map((u) => u.querySelector('.bubble').textContent.trim().slice(0, 30)).join(' | '));
  const li = users[P.nth];
  if (P.step === 'edit' || P.step === 'send') {
    li.querySelector('[data-edit]').click();
    const ta = await waitFor(() => li.querySelector('.edit-box textarea'));
    log('편집 상자 열림', !!ta, '처음 내용:', ta && ta.value);
    ta.value = P.text;
    if (P.step === 'send') {
      const before = document.querySelector('#detail-head h2').textContent.trim();
      li.querySelector('.edit-box [type=submit]').click();
      const opened = await waitFor(() => { const h = document.querySelector('#detail-head h2'); return h && h.textContent.trim() !== before && h.textContent.includes('(수정)') ? h.textContent.trim() : null; }, 20000);
      log('갈라진 세션으로 이동:', opened, '토스트:', document.querySelector('#toast').textContent);
      const reply = await waitFor(() => { const a = [...document.querySelectorAll('#timeline li.ev.assistant')]; const last = a[a.length - 1]; return last && /EDITED/.test(last.textContent) ? last.textContent.trim() : null; }, 60000);
      log('새 응답:', reply);
      log('타임라인 사용자 말:', [...document.querySelectorAll('#timeline li.ev.user .bubble')].map((b) => b.textContent.trim().slice(0, 40)).join(' | '));
    } else {
      // 찍을 때 마우스가 없으니 다른 말의 버튼도 보이게
      document.querySelectorAll('.msg-actions').forEach((m) => (m.style.opacity = 1));
      li.scrollIntoView({ block: 'center' });
    }
  } else if (P.step === 'rewind') {
    li.querySelector('[data-rewind]').click();
    await waitFor(() => /지웠어요|휴지통/.test(document.querySelector('#toast').textContent), 20000);
    log('토스트:', document.querySelector('#toast').textContent);
    await sleep(2500);
    log('남은 사용자 말:', [...document.querySelectorAll('#timeline li.ev.user .bubble')].map((b) => b.textContent.trim().slice(0, 40)).join(' | '));
  } else if (P.step === 'trash') {
    document.querySelector('#trash-session').click();
    await waitFor(() => /휴지통/.test(document.querySelector('#toast').textContent), 20000);
    log('토스트:', document.querySelector('#toast').textContent);
    await sleep(4000);
    log('목록에 남아 있나:', !!document.querySelector(`.card[data-id="${P.sid}"]`), '· 상세 열림:', !document.querySelector('#detail').hidden);
  }
})();
