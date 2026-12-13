// 스모크에서 실행: 가짜 세션을 열고, 이미지가 그려졌는지, 동영상 프레임 뽑기가 되는지 본다
(async () => {
  const log = (...a) => console.log('[QA]', ...a);
  document.querySelector('.card[data-id="11111111-2222-3333-4444-555555555555"]').click();
  await new Promise((r) => setTimeout(r, 1500));
  const imgs = [...document.querySelectorAll('#timeline img.thumb')];
  await Promise.all(imgs.map((i) => (i.complete ? 0 : new Promise((r) => { i.onload = r; i.onerror = r; }))));
  log('타임라인 이미지', imgs.length, '개, 로드됨', imgs.filter((i) => i.naturalWidth > 0).length, '개', imgs.map((i) => i.src.split(':')[0]).join(','));
  log('작업 중 보낸 말 표시', !!document.querySelector('.ev.user .tag'));
  // 3초짜리 동영상을 만들어 프레임 뽑기
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  const ctx = c.getContext('2d');
  const rec = new MediaRecorder(c.captureStream(30), { mimeType: 'video/webm' });
  const chunks = []; rec.ondataavailable = (e) => chunks.push(e.data);
  rec.start();
  const t0 = performance.now();
  await new Promise((done) => { (function draw() { const t = (performance.now() - t0) / 1000; ctx.fillStyle = `hsl(${t * 120},70%,50%)`; ctx.fillRect(0, 0, 320, 180); ctx.fillStyle = '#fff'; ctx.font = '40px sans-serif'; ctx.fillText(t.toFixed(1) + 's', 100, 100); if (t < 3) requestAnimationFrame(draw); else done(); })(); });
  rec.stop();
  await new Promise((r) => (rec.onstop = r));
  const blob = new Blob(chunks, { type: 'video/webm' });
  const saved = await window.forge.saveBytes('qa-video.webm', await blob.arrayBuffer());
  try {
    const f = await ForgeMedia.extractFrames(saved.url, 'qa-video.webm');
    log('동영상 프레임', f.frames.length, '장', f.note, f.frames[0]);
  } catch (e) { log('동영상 프레임 실패', e.message); }
  // 결과 프레임을 화면에 띄워 함께 찍는다
  document.querySelector('#composer-hint').textContent = 'QA 완료';
})();
