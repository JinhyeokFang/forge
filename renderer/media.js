// 이미지·동영상 — 대화 기록에서 보여 주기, 지시에 첨부하기
(function () {
  const api = window.forge;
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|heic)$/i;
  const VID_EXT = /\.(mp4|mov|m4v|webm)$/i;
  const fileUrl = (p) => `forge-file://local${encodeURI(p)}`;

  // ---------- 보여 주기 ----------

  function thumbs(urls) {
    if (!urls || !urls.length) return '';
    return `<div class="media-row">${urls.map((u) => `<img class="thumb" src="${esc(u)}" data-lightbox="${esc(u)}" loading="lazy" alt="이미지" />`).join('')}</div>`;
  }

  /** 글 속의 이 Mac 경로 중 그림·동영상을 찾아 미리보기로 */
  function pathsIn(text) {
    const out = [];
    const re = /(?:^|[\s(`'"“:])((?:~|\/Users|\/private|\/tmp|\/Volumes)\/[^\s`'"”)<>]+?\.(?:png|jpe?g|gif|webp|bmp|svg|heic|mp4|mov|m4v|webm))(?=$|[\s`'"”),.<>:])/gi;
    let m;
    while ((m = re.exec(text || ''))) {
      const p = m[1].replace(/^~/, window.FORGE_HOME || '~');
      if (!out.includes(p)) out.push(p);
      if (out.length >= 8) break;
    }
    return out;
  }
  function previews(text) {
    const paths = pathsIn(text);
    if (!paths.length) return '';
    return `<div class="media-row">${paths
      .map((p) =>
        VID_EXT.test(p)
          ? `<video class="thumb video" src="${esc(fileUrl(p))}" preload="metadata" muted data-lightbox="${esc(fileUrl(p))}" data-video="1" title="${esc(p)}"></video>`
          : `<img class="thumb" src="${esc(fileUrl(p))}" data-lightbox="${esc(fileUrl(p))}" loading="lazy" title="${esc(p)}" alt="" data-hide-broken="1" />`,
      )
      .join('')}</div>`;
  }

  // 없는 파일을 가리키는 미리보기는 숨긴다 (인라인 onerror 는 CSP 에 막힘)
  document.addEventListener('error', (e) => {
    const t = e.target;
    if (t && t.dataset && t.dataset.hideBroken) t.remove();
  }, true);

  // 크게 보기
  const box = document.createElement('div');
  box.id = 'lightbox';
  box.hidden = true;
  document.body.appendChild(box);
  function openLightbox(url, isVideo) {
    box.innerHTML = isVideo ? `<video src="${esc(url)}" controls autoplay></video>` : `<img src="${esc(url)}" alt="" />`;
    box.hidden = false;
  }
  box.addEventListener('click', (e) => { if (e.target === box || e.target.tagName === 'IMG') { box.hidden = true; box.innerHTML = ''; } });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !box.hidden) { e.stopPropagation(); box.hidden = true; box.innerHTML = ''; } }, true);
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-lightbox]');
    if (!t) return;
    e.stopPropagation();
    openLightbox(t.dataset.lightbox, !!t.dataset.video);
  }, true);

  // ---------- 첨부 ----------

  /** 동영상에서 프레임을 뽑는다 — ffmpeg 없이 <video> + canvas 로 */
  async function extractFrames(url, name, onProgress) {
    const v = document.createElement('video');
    v.crossOrigin = 'anonymous';
    v.muted = true;
    v.preload = 'auto';
    v.src = url;
    await new Promise((ok, fail) => { v.onloadedmetadata = ok; v.onerror = () => fail(new Error('동영상을 열지 못했어요')); });
    const dur = isFinite(v.duration) ? v.duration : 0;
    const count = dur <= 0 ? 1 : dur <= 16 ? Math.max(1, Math.floor(dur)) : 16;
    const step = dur / count;
    const scale = Math.min(1, 1280 / (v.videoWidth || 1280));
    const c = document.createElement('canvas');
    c.width = Math.round((v.videoWidth || 1280) * scale);
    c.height = Math.round((v.videoHeight || 720) * scale);
    const ctx = c.getContext('2d');
    const frames = [];
    for (let i = 0; i < count; i++) {
      const t = Math.min(dur - 0.05, i * step + step / 2);
      await new Promise((ok) => { v.onseeked = ok; v.currentTime = Math.max(0, t || 0); });
      ctx.drawImage(v, 0, 0, c.width, c.height);
      const blob = await new Promise((ok) => c.toBlob(ok, 'image/png'));
      const saved = await api.saveBytes(`${name.replace(/\.[^.]+$/, '')}-frame-${String(i + 1).padStart(2, '0')}-${t.toFixed(1)}s.png`, await blob.arrayBuffer());
      frames.push(saved.path);
      if (onProgress) onProgress(i + 1, count);
    }
    const note = dur > 16 ? `전체 ${dur.toFixed(0)}초에서 고르게 ${count}장` : `1초 간격 ${count}장`;
    return { frames, note, duration: dur };
  }

  /**
   * 첨부 칸 — 버튼·붙여넣기·끌어다 놓기로 그림·동영상을 받는다
   * el: 칩을 그릴 요소, dropTarget: 붙여넣기·끌어다 놓기를 받을 요소
   */
  function createTray(el, dropTarget) {
    let items = []; // { name, kind, path?, file?, url }
    const render = () => {
      el.hidden = !items.length;
      el.innerHTML = items
        .map(
          (it, i) => `<span class="chip">${
            it.kind === 'video' ? `<video src="${esc(it.url)}" muted preload="metadata"></video>` : `<img src="${esc(it.url)}" alt="" />`
          }<span>${esc(it.name)}</span><button type="button" data-rm="${i}" title="빼기" aria-label="빼기"><svg class="i" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7"/></svg></button></span>`,
        )
        .join('');
      el.querySelectorAll('[data-rm]').forEach((b) => (b.onclick = () => { items.splice(+b.dataset.rm, 1); render(); }));
    };
    const kindOf = (name, type) => (VID_EXT.test(name) || /^video\//.test(type || '') ? 'video' : 'image');
    function addFile(file) {
      const p = api.pathForFile(file);
      const kind = kindOf(file.name, file.type);
      if (!/^(image|video)\//.test(file.type || '') && !IMG_EXT.test(file.name) && !VID_EXT.test(file.name)) return;
      items.push({ name: file.name || (kind === 'video' ? '동영상' : '붙여넣은 이미지.png'), kind, path: p, file: p ? null : file, url: p ? fileUrl(p) : URL.createObjectURL(file) });
      render();
    }
    function addPath(p) {
      const name = p.split('/').pop();
      items.push({ name, kind: kindOf(name), path: p, url: fileUrl(p) });
      render();
    }
    dropTarget.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files || [])];
      if (!files.length) return;
      e.preventDefault();
      files.forEach(addFile);
    });
    dropTarget.addEventListener('dragover', (e) => { e.preventDefault(); dropTarget.classList.add('drop'); });
    dropTarget.addEventListener('dragleave', () => dropTarget.classList.remove('drop'));
    dropTarget.addEventListener('drop', (e) => {
      e.preventDefault();
      dropTarget.classList.remove('drop');
      [...(e.dataTransfer?.files || [])].forEach(addFile);
    });

    /** 보내기 직전: 첨부 폴더로 옮기고, 동영상은 프레임을 뽑는다 */
    async function prepare(onStatus) {
      const out = [];
      for (const it of items) {
        let saved;
        if (it.path) saved = await api.copyFile(it.path);
        else saved = await api.saveBytes(it.name, await it.file.arrayBuffer());
        if (!saved) continue;
        if (it.kind === 'video') {
          onStatus && onStatus(`${it.name} 프레임 뽑는 중…`);
          const f = await extractFrames(saved.url, it.name, (n, total) => onStatus && onStatus(`${it.name} 프레임 ${n}/${total}`));
          out.push({ kind: 'video', name: it.name, path: saved.path, frames: f.frames, frameNote: f.note });
        } else out.push({ kind: 'image', name: it.name, path: saved.path });
      }
      return out;
    }

    return {
      pick: async () => (await api.pickMedia()).forEach(addPath),
      prepare,
      clear: () => { items = []; render(); },
      get count() { return items.length; },
    };
  }

  window.ForgeMedia = { thumbs, previews, createTray, fileUrl, extractFrames };
})();
