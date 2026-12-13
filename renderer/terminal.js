/* global Terminal, FitAddon */
// 앱 안 내장 터미널 — xterm.js 화면을 main 의 node-pty 와 잇는다.
// 바깥 터미널 앱은 열지 않는다. 쓰는 곳: 상세 화면의 「터미널」 패널, 로그인·폴더 신뢰 창.
(function () {
  const api = window.forge;
  const live = new Map(); // key → handle

  api.onTermData((key, data) => { const h = live.get(key); if (h) h.onData(data); });
  api.onTermExit((key, code) => { const h = live.get(key); if (h) h.onExit(code); });

  function theme() {
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    return dark
      ? { background: '#141416', foreground: '#e6e6ea', cursor: '#8b8bf0', selectionBackground: '#3a3a5a' }
      : { background: '#fbfbfa', foreground: '#1d1d1f', cursor: '#5b5bd6', selectionBackground: '#d8d8f4' };
  }

  // 다크·라이트를 바꾸면 떠 있는 터미널 색도 바로 따라간다
  const shown = new Set();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    for (const xt of shown) xt.options.theme = theme();
  });

  /**
   * container 안에 터미널을 띄운다.
   * spec: { kind: 'attach', shortId } | { kind: 'trust', cwd } | { kind: 'login' }
   * 돌려주는 것: { key, spec, ready(Promise), send(data), focus(), close(), exited }
   */
  function open(container, spec, { onExit } = {}) {
    const key = `${spec.kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    container.innerHTML = '';
    const xt = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
      fontSize: 12.5,
      lineHeight: 1.15,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5000,
      macOptionIsMeta: true,
      theme: theme(),
    });
    const fit = new FitAddon.FitAddon();
    xt.loadAddon(fit);
    xt.open(container);
    shown.add(xt);
    try { fit.fit(); } catch { /* 아직 크기 없음 */ }

    let gotData;
    const ready = new Promise((r) => (gotData = r));
    const h = {
      key,
      spec,
      ready,
      exited: false,
      onData(d) { xt.write(d); gotData(); },
      onExit(code) {
        h.exited = true;
        xt.write(`\r\n\x1b[2m— 끝났어요 (코드 ${code}) —\x1b[0m\r\n`);
        live.delete(key);
        gotData();
        if (onExit) onExit(code);
      },
      send(data) { if (!h.exited) api.termWrite(key, data); },
      focus() { xt.focus(); },
      fit() { try { fit.fit(); api.termResize(key, xt.cols, xt.rows); } catch { /* */ } },
      close() {
        ro.disconnect();
        live.delete(key);
        if (!h.exited) api.termClose(key);
        shown.delete(xt);
        xt.dispose();
        container.innerHTML = '';
      },
    };
    live.set(key, h);
    xt.onData((d) => h.send(d));
    const ro = new ResizeObserver(() => h.fit());
    ro.observe(container);

    api.termOpen(key, spec, { cols: xt.cols, rows: xt.rows }).then((r) => {
      if (!r || !r.ok) { xt.write(`\x1b[31m${(r && r.message) || '터미널을 띄우지 못했어요'}\x1b[0m\r\n`); h.exited = true; live.delete(key); gotData(); return; }
      h.fit();
    });
    setTimeout(() => xt.focus(), 50);
    return h;
  }

  window.ForgeTerm = { open };
})();
