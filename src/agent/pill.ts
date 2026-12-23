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
      '</style><div class="p" id="p"><div class="bar" id="bar" title="Drag to move"><span id="title">⠿ Flows · drag to move</span><span><button id="mode" hidden title="Switch between talking to Claude and typing exact commands">use commands</button><button id="min" title="Hide or show">–</button></span></div><div class="row"><input id="box" placeholder="say or type what to do" autocomplete="off"><button id="mic" title="Talk (Alt+R). Chrome sends the audio to Google to turn it into words.">🎙</button><button id="go">Send</button></div>' +
      '<div class="log" id="log"></div><div class="hint" id="hint">Alt+T type · Enter runs what is in the box · Esc skips</div></div>';
    document.documentElement.appendChild(host);
    const $ = (id) => root.getElementById(id);
    const [box, log, hint, go, mode, mic, title] = ['box', 'log', 'hint', 'go', 'mode', 'mic', 'title'].map($);
    // With --claude, what you type goes to a Claude that drives this window, and its reply comes back here.
    let viaClaude = true;
    const HINT = () => (window.flowsClaude && viaClaude ? 'Talking to Claude: type or press the mic (Alt+R). Enter sends.' : 'Alt+T type · Enter runs what is in the box · Esc skips');
    const label = () => {
      const claude = !!window.flowsClaude;
      mode.hidden = !claude;
      mode.textContent = viaClaude ? 'use commands' : 'use Claude';
      title.textContent = claude ? (viaClaude ? '⠿ Flows · talking to Claude' : '⠿ Flows · exact commands') : '⠿ Flows · drag to move';
      box.placeholder = claude && viaClaude ? 'tell Claude what to do' : 'say or type what to do';
      hint.textContent = HINT();
    };
    mode.onclick = () => { viaClaude = !viaClaude; label(); box.focus(); };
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
      say(result.commands.length ? 'I understood' + (result.confident ? '' : ' (not sure)') + ': fix it if wrong, Enter to run' : "I didn't understand. Write it as commands (click Sign in; fill Email with a@b.c)" + (window.flowsClaude ? ' or switch to Claude (top right).' : ''));
    };
    // A value Flows needs and does not have: a masked box, answered here, never typed to the assistant.
    window.__flowsAsk = (what) => new Promise((done) => {
      box.type = 'password'; box.placeholder = what; box.value = ''; box.focus(); hint.textContent = 'Type the value for ' + what + ' here. Enter to use it, Esc to cancel.';
      const finish = (value) => { box.removeEventListener('keydown', onKey, true); box.type = 'text'; box.value = ''; label(); done(value); };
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
        } else if (text !== '' && window.flowsClaude && viaClaude) {
          say('› ' + text, true); box.value = ''; hint.textContent = 'Claude is working…';
          say('Claude: ' + await window.flowsClaude(text), true);
          label();
        } else if (text !== '') {
          say('› ' + text, true);
          review(text, await window.flowsHear(text));
        }
      } finally { go.disabled = false; box.focus(); }
    };
    go.onclick = submit;
    box.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') submit(); if (e.key === 'Escape') { if (heard !== null) { box.value = ''; submit(); } else box.blur(); } };
    for (const type of ['keyup', 'keypress']) box.addEventListener(type, (e) => e.stopPropagation());
    // Talking: the browser's own speech input. Chrome sends the audio to Google to turn it into words, so it says so.
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    let recognition = null;
    const listen = () => {
      if (recognition) { recognition.stop(); return; }
      if (!Recognition) { say('This browser has no speech input. Use your computer dictation in the box instead.'); return; }
      recognition = new Recognition();
      recognition.interimResults = true; recognition.continuous = false; recognition.lang = navigator.language || 'en-US';
      let final = '';
      recognition.onstart = () => { mic.classList.add('on'); box.value = ''; hint.textContent = 'Listening… (Chrome sends the audio to Google to turn it into words)'; };
      recognition.onresult = (e) => { final = ''; let interim = ''; for (const r of e.results) (r.isFinal ? (final += r[0].transcript) : (interim += r[0].transcript)); box.value = (final + interim).trim(); };
      recognition.onerror = (e) => say(e.error === 'not-allowed' ? 'The microphone is blocked here: allow it in the address bar, or use your computer dictation in the box.' : 'Speech input did not work in this window (' + e.error + '). Use your computer dictation in the box instead.');
      recognition.onend = () => { mic.classList.remove('on'); recognition = null; label(); if (final.trim() !== '') { box.value = final.trim(); submit(); } };
      recognition.start();
    };
    mic.onclick = listen;
    addEventListener('keydown', (e) => { if (e.altKey && e.code === 'KeyT') { e.preventDefault(); box.focus(); } if (e.altKey && e.code === 'KeyR') { e.preventDefault(); listen(); } }, true);
    const sync = async () => { const all = window.flowsLog ? await window.flowsLog() : []; log.textContent = ''; for (const [text, bold] of all.slice(-30)) say(text, bold, true); if (all.length === 0) say(window.flowsClaude && viaClaude ? 'Ready. Tell Claude what to do: type, or press the mic.' : 'Flows is ready. Type what to do (Alt+T).'); };
    window.__flowsSync = () => { label(); return sync(); }; // Flows calls this when it did something, so you watch it happen
    setTimeout(window.__flowsSync, 0);
  };
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
})();`;

// The cursor: shows the person where Flows is about to act. It glides to the element, rings it, says what it is doing
// there, and ripples on a click. It ignores the mouse (pointer-events:none), so it never gets in the way of a click.
export const CURSOR = String.raw`(() => {
  if (window.top !== window || window.__flowsCursor) return;
  let host = null, root = null;
  const make = () => {
    host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483646';
    root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = '<style>' +
      '#c{position:fixed;left:0;top:0;width:22px;height:22px;transition:transform .45s cubic-bezier(.3,.7,.3,1);filter:drop-shadow(0 2px 3px #0007)}' +
      '#t{position:absolute;left:20px;top:20px;white-space:nowrap;background:#7c3aed;color:#fff;font:12px/1.3 system-ui,sans-serif;padding:3px 8px;border-radius:6px;opacity:0;transition:opacity .2s}' +
      '#r{position:fixed;border:2px solid #7c3aed;border-radius:8px;box-shadow:0 0 0 4px #7c3aed33;opacity:0;transition:all .3s}' +
      '.w{position:fixed;width:16px;height:16px;margin:-8px 0 0 -8px;border-radius:50%;background:#7c3aed88;animation:w .55s ease-out forwards}' +
      '@keyframes w{to{transform:scale(3.5);opacity:0}}' +
      '</style><div id="r"></div><div id="c"><svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l15 9-6.5 1.5L8.5 19z" fill="#7c3aed" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg><div id="t"></div></div>';
    let at = { x: innerWidth / 2, y: innerHeight / 2 };
    try { at = JSON.parse(sessionStorage.getItem('flowsCursor') || 'null') || at; } catch {}
    root.getElementById('c').style.transform = 'translate(' + at.x + 'px,' + at.y + 'px)';
    document.documentElement.appendChild(host);
  };
  let fade = 0;
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  // Called by Flows before it acts: x, y is the middle of the element, box its edges, click whether to ripple.
  window.__flowsCursor = async (x, y, box, text, click) => {
    if (!host || !host.isConnected) make();
    const [c, t, r] = ['c', 't', 'r'].map((id) => root.getElementById(id));
    t.textContent = text; t.style.opacity = '1';
    Object.assign(r.style, { left: box.x - 4 + 'px', top: box.y - 4 + 'px', width: box.width + 8 + 'px', height: box.height + 8 + 'px', opacity: '1' });
    c.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    try { sessionStorage.setItem('flowsCursor', JSON.stringify({ x, y })); } catch {}
    await wait(500);
    if (click) { const w = document.createElement('div'); w.className = 'w'; w.style.left = x + 'px'; w.style.top = y + 'px'; root.appendChild(w); setTimeout(() => w.remove(), 600); await wait(120); }
    clearTimeout(fade);
    fade = setTimeout(() => { r.style.opacity = '0'; t.style.opacity = '0'; }, 1200);
  };
})();`;
