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
      '.row{display:flex;gap:6px;align-items:center}' +
      'button{border:0;border-radius:8px;padding:6px 10px;background:#3f3f46;color:#fff;cursor:pointer}' +
      'button.on{background:#dc2626}' +
      'input{flex:1;min-width:0;border:1px solid #52525b;background:#27272a;color:#fff;border-radius:8px;padding:6px 8px}' +
      '.log{max-height:150px;overflow:auto;white-space:pre-wrap;color:#a1a1aa;font-size:12px}' +
      '.log b{color:#f4f4f5;font-weight:600}.hint{color:#71717a;font-size:11px}' +
      '</style><div class="p"><div class="row"><input id="box" placeholder="say or type what to do" autocomplete="off"><button id="go">Run</button></div>' +
      '<div class="log" id="log"></div><div class="hint" id="hint">Alt+T type · Enter runs what is in the box · Esc skips</div></div>';
    document.documentElement.appendChild(host);
    const $ = (id) => root.getElementById(id);
    const [box, log, hint, go] = ['box', 'log', 'hint', 'go'].map($);
    let heard = null; // set while the box shows what I understood
    // The log lives in Flows (not in the page), so it survives the page changing under it.
    const say = (text, bold, restoring) => { if (!restoring && window.flowsNote) window.flowsNote(text, !!bold); const line = document.createElement(bold ? 'b' : 'span'); line.textContent = text + '\n'; log.appendChild(line); log.scrollTop = log.scrollHeight; };
    const review = (said, result) => {
      for (const note of result.notes) say(note);
      if (result.ran) { heard = null; box.value = ''; sync(); return; }
      heard = said; box.value = result.commands.join('; ');
      say(result.commands.length ? 'I understood' + (result.confident ? '' : ' (not sure)') + ': fix it if wrong, Enter to run' : "I didn't understand. Write it as commands (click Sign in; fill Email with a@b.c)");
    };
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
