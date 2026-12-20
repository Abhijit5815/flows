// The floating pill: a small panel inside the page the agent drives. Type what to do (Alt+T focuses the box), the words
// show as what Flows understood, and Enter runs them. It sits in a closed shadow root, so it is not part of the page the
// agent reads or clicks. Speaking is done to Claude, which drives Flows through `flows mcp`; the pill never listens.
export const PILL = String.raw`(() => {
  if (window.top !== window || window.__flowsPill) return;
  window.__flowsPill = true;
  const start = () => {
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = '<style>' +
      '*{box-sizing:border-box;font:13px/1.4 system-ui,sans-serif}' +
      '.p{width:340px;background:#18181b;color:#f4f4f5;border-radius:14px;box-shadow:0 8px 30px #0008;padding:10px;display:flex;flex-direction:column;gap:8px}' +
      '.bar{display:flex;justify-content:space-between;align-items:center;cursor:grab;touch-action:none;user-select:none;color:#71717a;font-size:11px;margin:-4px -4px 0;padding:2px 4px}.bar:active{cursor:grabbing}.bar button{padding:0 8px;background:none;color:#a1a1aa}.p.min>:not(.bar){display:none}' +
      '.row{display:flex;gap:6px;align-items:center}' +
      'button{border:0;border-radius:8px;padding:6px 10px;background:#3f3f46;color:#fff;cursor:pointer}' +
      'button.on{background:#dc2626}' +
      'input{flex:1;min-width:0;border:1px solid #52525b;background:#27272a;color:#fff;border-radius:8px;padding:6px 8px}' +
      '.log{max-height:150px;overflow:auto;white-space:pre-wrap;color:#a1a1aa;font-size:12px}' +
      '.log b{color:#f4f4f5;font-weight:600}.hint{color:#71717a;font-size:11px}' +
      '</style><div class="p" id="p"><div class="bar" id="bar" title="Drag to move"><span>⠿ Flows · drag to move</span><button id="min" title="Hide or show">–</button></div><div class="row"><input id="box" placeholder="say or type what to do" autocomplete="off"><button id="go">Run</button></div>' +
      '<div class="log" id="log"></div><div class="hint" id="hint">Alt+T type · Enter runs what is in the box · Esc skips</div></div>';
    document.documentElement.appendChild(host);
    const $ = (id) => root.getElementById(id);
    const [box, log, hint, go] = ['box', 'log', 'hint', 'go'].map($);
    // Movable: drag the bar anywhere; the place (and whether it is folded) is kept as the page changes.
    const [panel, bar, min] = ['p', 'bar', 'min'].map($);
    const place = (x, y) => { const r = panel.getBoundingClientRect(); host.style.left = Math.max(0, Math.min(x, innerWidth - r.width)) + 'px'; host.style.top = Math.max(0, Math.min(y, innerHeight - 30)) + 'px'; host.style.right = host.style.bottom = 'auto'; };
    const keep = () => { try { sessionStorage.setItem('flowsPill', JSON.stringify({ x: host.offsetLeft, y: host.offsetTop, min: panel.classList.contains('min') })); } catch {} };
    try { const saved = JSON.parse(sessionStorage.getItem('flowsPill') || 'null'); if (saved) { panel.classList.toggle('min', !!saved.min); place(saved.x, saved.y); } } catch {}
    bar.onpointerdown = (e) => {
      if (e.target === min) return;
      const dx = e.clientX - host.offsetLeft, dy = e.clientY - host.offsetTop;
      bar.setPointerCapture(e.pointerId);
      bar.onpointermove = (m) => place(m.clientX - dx, m.clientY - dy);
      bar.onpointerup = () => { bar.onpointermove = bar.onpointerup = null; keep(); };
    };
    min.onclick = () => { panel.classList.toggle('min'); keep(); };
    let heard = null; // set while the box shows what I understood
    // The log lives in Flows (not in the page), so it survives the page changing under it.
    const say = (text, bold, restoring) => { if (!restoring && window.flowsNote) window.flowsNote(text, !!bold); const line = document.createElement(bold ? 'b' : 'span'); line.textContent = text + '\n'; log.appendChild(line); log.scrollTop = log.scrollHeight; };
    const review = (said, result) => {
      for (const note of result.notes) say(note);
      if (result.ran) { heard = null; box.value = ''; sync(); return; }
      heard = said; box.value = result.commands.join('; ');
      say(result.commands.length ? 'I understood' + (result.confident ? '' : ' (not sure)') + ': fix it if wrong, Enter to run' : "I didn't understand. Write it as commands (click Sign in; fill Email with a@b.c)");
    };
    // A value Flows needs and does not have: a masked box, answered here, never typed to the assistant.
    window.__flowsAsk = (label) => new Promise((done) => {
      box.type = 'password'; box.placeholder = label; box.value = ''; box.focus(); hint.textContent = 'Type the value for ' + label + ' here. Enter to use it, Esc to cancel.';
      const finish = (value) => { box.removeEventListener('keydown', onKey, true); box.type = 'text'; box.placeholder = 'say or type what to do'; box.value = ''; hint.textContent = 'Alt+T type · Enter runs what is in the box · Esc skips'; done(value); };
      const onKey = (e) => { if (e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); finish(box.value); } else if (e.key === 'Escape') { e.stopPropagation(); finish(null); } };
      box.addEventListener('keydown', onKey, true);
    });
    const submit = async () => {
      const text = box.value.trim();
      go.disabled = true;
      try {
        if (heard !== null) {
          const was = heard; heard = null; box.value = '';
          say('› ' + (text || '(skipped)'), true);
          await window.flowsRun(was, text);
          await sync();
        } else if (text !== '') {
          say('› ' + text, true);
          review(text, await window.flowsHear(text));
        }
      } finally { go.disabled = false; box.focus(); }
    };
    go.onclick = submit;
    box.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') submit(); if (e.key === 'Escape') { if (heard !== null) { box.value = ''; submit(); } else box.blur(); } };
    for (const type of ['keyup', 'keypress']) box.addEventListener(type, (e) => e.stopPropagation());
    addEventListener('keydown', (e) => { if (e.altKey && e.code === 'KeyT') { e.preventDefault(); box.focus(); } }, true);
    const sync = async () => { const all = window.flowsLog ? await window.flowsLog() : []; log.textContent = ''; for (const [text, bold] of all.slice(-30)) say(text, bold, true); if (all.length === 0) say('Flows is ready. Talk (Alt+R) or type.'); };
    setTimeout(sync, 0);
    window.flowsSync = sync;
  };
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
})();`;
