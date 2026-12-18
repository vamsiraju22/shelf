/* Shelf AI panel: pick a card → ✨ → streams a structured analysis (JSON checked against a schema). */
(function () {
  'use strict';
  const L = window.ShelfLLM;
  const KEY = 'shelfAI';
  const RETIRED_GEMINI = new Set(['gemini-2.5-flash', 'gemini-2.5-flash-lite']);
  let cfg = { provider: 'gemini', keys: {}, models: {} };
  let ctrl = null, boardCtrl = null, current = null;

  const $ = (h) => { const d = document.createElement('div'); d.innerHTML = h.trim(); return d.firstChild; };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // Typewriter: reveals text letter by letter at a steady pace, decoupled from how
  // the network chunks arrive. feed(fullText) on each stream delta; finish(fullText)
  // when the stream ends (resolves once the last letter is shown); stop() to cut it short.
  function typewriter(el, opts) {
    opts = opts || {};
    const step = opts.step || 1;          // letters revealed per tick
    const interval = opts.interval || 14; // ms per tick → ~70 chars/sec
    let full = '', shown = 0, timer = null, ended = false, resolveDone = null;
    function render() { el.textContent = full.slice(0, shown); if (opts.scroll) el.scrollTop = 1e9; }
    function tick() {
      if (shown < full.length) { shown = Math.min(full.length, shown + step); render(); }
      if (shown >= full.length && ended) { clearInterval(timer); timer = null; if (resolveDone) resolveDone(); }
    }
    return {
      feed(f) { full = f; if (!timer) timer = setInterval(tick, interval); },
      finish(f) { if (f != null) full = f; ended = true; return new Promise(res => {
        resolveDone = res;
        if (shown >= full.length) { if (timer) { clearInterval(timer); timer = null; } render(); res(); }
      }); },
      stop() { if (timer) { clearInterval(timer); timer = null; } full = ''; }
    };
  }

  // Pacer: shows streamed text at a steady, readable speed no matter how the network chunks it.
  // Letter by letter at ~60 chars/sec (about 10 words/sec). If the model gets ahead it speeds up
  // gently to catch up (never above 120 chars/sec, i.e. at most ~2 letters per frame), so a reply that
  // arrives all at once still reads as live typing.
  // feed(fullText) on each delta; finish(fullText) resolves once everything has been shown.
  function pacer(onShown, opts) {
    opts = opts || {};
    const base = opts.cps || 60, catchUp = opts.catchUp || 4, maxCps = opts.maxCps || 120;
    let target = '', shown = 0, raf = null, last = 0, ended = false, done = null, carry = 0;
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const sched = (f) => (typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame(f) : setTimeout(() => f(now()), 16));
    function tick(ts) {
      raf = null;
      const t = ts || now();
      const dt = Math.min(80, Math.max(0, t - last)); last = t;
      const backlog = target.length - shown;
      if (backlog > 0) {
        const cps = Math.min(maxCps, Math.max(base, backlog / catchUp));
        carry += cps * dt / 1000;
        let n = Math.floor(carry); carry -= n;
        if (n > 0) {
          shown = Math.min(target.length, shown + n);
          onShown(target.slice(0, shown), false);
        }
      }
      if (shown >= target.length && ended) { onShown(target, true); if (done) done(); return; }
      raf = sched(tick);
    }
    function start() { if (!raf) { last = now(); raf = sched(tick); } }
    return {
      feed(full) { target = full; start(); },
      reset() { target = ''; shown = 0; carry = 0; },   // a busy-retry restarts the reply from the first letter
      finish(full) { if (full != null) target = full; ended = true; start(); return new Promise(res => { done = res; }); },
      stop() { if (raf && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(raf); raf = null; ended = true; if (done) done(); }
    };
  }

  // ── Board summary input (A): the richest meaningful TEXT per item type, plus
  // provenance, kept compact and token-bounded. Deliberately omits imageData —
  // base64 blobs are useless to a text read and would blow up the request. ──
  function boardTextFor(d) {
    const t = d.type;
    if (t === 'highlight') return (d.hlText || d.text || '').slice(0, 300);
    if (t === 'link') return [d.title || '', d.url || ''].filter(Boolean).join(' — ').slice(0, 300);
    if (t === 'template') return (d.fields || []).map(f => (f.label || f.key || '') + ': ' + (f.value || '')).join('; ').slice(0, 300);
    if (t === 'screenshot' || t === 'image') return (d.note || d.title || '').slice(0, 300);
    return (d.text || d.note || '').slice(0, 300);
  }
  function boardItemForModel(d) {
    const o = { type: d.type, title: (d.title || '').slice(0, 100), text: boardTextFor(d), tags: d.tags || [] };
    const src = d.sourceTitle || d.sourceUrl;
    if (src) o.source = String(src).slice(0, 100);
    if (d.type === 'screenshot' || d.type === 'image') o.is_image = true;
    return o;
  }

  // ── Board summary images (B): take up to `max` real screenshots, downscale each
  // (max 640px, JPEG q0.72) so the request stays small, return base64 inlineData. ──
  function downscaleToInline(dataUrl, maxDim, quality) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
          if (!w || !h) return reject(new Error('empty image'));
          const scale = Math.min(1, maxDim / Math.max(w, h));
          w = Math.max(1, Math.round(w * scale)); h = Math.max(1, Math.round(h * scale));
          const c = document.createElement('canvas'); c.width = w; c.height = h;
          c.getContext('2d').drawImage(img, 0, 0, w, h);
          const out = c.toDataURL('image/jpeg', quality);
          resolve({ mimeType: 'image/jpeg', data: out.slice(out.indexOf(',') + 1) });
        } catch (e) { reject(e); }
      };
      img.onerror = () => reject(new Error('could not load image'));
      img.src = dataUrl;
    });
  }
  async function collectBoardImages(items, max) {
    const withImg = items.filter(d => typeof d.imageData === 'string' && d.imageData.indexOf('data:image') === 0).slice(0, max);
    const out = [];
    for (const d of withImg) {
      try { out.push(await downscaleToInline(d.imageData, 640, 0.72)); } catch (e) { /* skip unreadable image */ }
    }
    return out;
  }

  function detectProviderForKey(k) {
    if (/^AIza[0-9A-Za-z_-]{10,}/.test(k)) return 'gemini';
    if (/^sk-ant-/.test(k)) return 'anthropic';
    return null;
  }

  async function loadCfg() {
    try {
      const r = await chrome.storage.local.get(KEY);
      if (r[KEY]) {
        const s = r[KEY];
        cfg = {
          provider: s.provider || 'gemini',
          keys: Object.assign({}, s.keys),
          models: Object.assign({}, s.models)
        };
        let dirty = false;
        // Recover a Google API key previously saved while Anthropic was selected by default.
        if (cfg.keys.anthropic && /^AIza/.test(cfg.keys.anthropic) && !cfg.keys.gemini) {
          cfg.keys.gemini = cfg.keys.anthropic;
          delete cfg.keys.anthropic;
          cfg.provider = 'gemini';
          dirty = true;
        }
        if (RETIRED_GEMINI.has(cfg.models.gemini)) {
          delete cfg.models.gemini;
          dirty = true;
        }
        if (dirty) saveCfg();
      }
    } catch (e) {}
  }
  async function saveCfg() { try { await chrome.storage.local.set({ [KEY]: cfg }); } catch (e) {} }

  const root = $(`
  <div id="aiModal" class="ai-hide">
    <div class="ai-box" role="dialog" aria-label="AI analysis">
      <div class="ai-head"><b>✨ AI analysis</b><span class="ai-ver"></span><span class="ai-sp"></span><button class="ai-x" id="aiClose" aria-label="Close">✕</button></div>
      <div class="ai-row">
        <label>Model
          <select id="aiProv"></select>
        </label>
        <label class="ai-grow">API key <span class="ai-dim">(stored only on this device)</span>
          <input id="aiKey" type="password" placeholder="paste key" autocomplete="off" spellcheck="false">
        </label>
      </div>
      <div class="ai-lbl">Note <span id="aiStatus" class="ai-dim"></span></div>
      <div id="aiSrc" class="ai-src"></div>
      <div id="aiResult"></div>
      <div class="ai-foot">
        <button class="ai-btn" id="aiStop" disabled>Stop</button>
        <span class="ai-sp"></span>
        <button class="ai-btn ai-pri" id="aiRun">Simplify &amp; tag</button>
        <button class="ai-btn ai-pri" id="aiApply" disabled>Add tags to card</button>
      </div>
    </div>
  </div>`);
  document.body.appendChild(root);
  const q = (id) => root.querySelector('#' + id);

  Object.keys(L.PROVIDERS).forEach(k => { const o = document.createElement('option'); o.value = k; o.textContent = L.PROVIDERS[k].label; q('aiProv').appendChild(o); });
  function keyPlaceholder() {
    return cfg.provider === 'gemini' ? 'paste Google Gemini API key (AIza…)' : 'paste Anthropic API key (sk-ant-…)';
  }
  function syncKey() {
    q('aiProv').value = cfg.provider;
    q('aiKey').value = cfg.keys[cfg.provider] || '';
    q('aiKey').placeholder = keyPlaceholder();
  }
  function applyKeyInput(inputEl) {
    const val = inputEl.value.trim();
    const detected = detectProviderForKey(val);
    if (detected && detected !== cfg.provider) cfg.provider = detected;
    cfg.keys[cfg.provider] = val;
    syncKey();
    syncBoardKey();
    saveCfg();
  }
  q('aiProv').addEventListener('change', () => { cfg.provider = q('aiProv').value; syncKey(); syncBoardKey(); saveCfg(); });
  q('aiKey').addEventListener('input', () => applyKeyInput(q('aiKey')));
  q('aiKey').addEventListener('change', () => applyKeyInput(q('aiKey')));

  function close() { if (ctrl) ctrl.abort(); root.classList.add('ai-hide'); }
  q('aiClose').addEventListener('click', close);
  root.addEventListener('mousedown', e => { if (e.target === root) close(); });
  q('aiStop').addEventListener('click', () => { if (ctrl) ctrl.abort(); });

  // Clean result: a plain-language summary that types on, plus clickable tag chips.
  // The schema/validation/retry still runs underneath — the user just never sees it.
  function showResult(d) {
    q('aiResult').innerHTML =
      '<div class="ai-card"><div class="ai-sum"></div>' +
      '<div class="ai-tags">' + (d.tags || []).map(t => '<span class="ai-tagchip">#' + esc(t) + '</span>').join('') + '</div></div>';
    const sumEl = q('aiResult').querySelector('.ai-sum');
    const tw = typewriter(sumEl);
    tw.feed(d.summary || '');
    return tw.finish(d.summary || '');
  }

  async function run() {
    if (!current) return;
    applyKeyInput(q('aiKey'));
    const apiKey = cfg.keys[cfg.provider];
    q('aiResult').innerHTML = '';
    q('aiApply').disabled = true; current.result = null;
    if (!apiKey) { q('aiStatus').textContent = '— add an API key first'; return; }
    ctrl = new AbortController();
    q('aiRun').disabled = true; q('aiStop').disabled = false;
    q('aiStatus').textContent = '— thinking…';
    try {
      const out = await L.analyze({
        provider: cfg.provider, apiKey, model: (cfg.models || {})[cfg.provider], note: current.text, signal: ctrl.signal,
        onStatus: (s) => { q('aiStatus').textContent = '— ' + s.message; }
      });
      if (out.ok) {
        current.result = out.data;
        q('aiStatus').textContent = out.fellBack ? '— answered by backup model ' + out.model : '';
        await showResult(out.data);
        q('aiApply').disabled = false;
      } else {
        q('aiStatus').textContent = out.fatal ? '— ' + (out.errors[0] || 'something went wrong') : '— couldn’t read this note, try again';
      }
    } catch (e) {
      q('aiStatus').textContent = e && e.name === 'AbortError' ? '— stopped' : '— ' + ((e && e.message) || e);
    } finally { q('aiRun').disabled = false; q('aiStop').disabled = true; ctrl = null; }
  }
  q('aiRun').addEventListener('click', run);
  q('aiApply').addEventListener('click', async () => {
    if (current && current.result && current.onApply) { await current.onApply(current.result); close(); }
  });
  root.addEventListener('keydown', e => { if (e.key === 'Escape') close(); e.stopPropagation(); });

  // ── Prompt for the board chat (grounded in numbered cards) ───────────────────
  const ASK_SYSTEM =
    'You are Shelf’s research assistant, as capable and helpful as a top general AI assistant. The user keeps notes, ' +
    'highlights, links and screenshots on a whiteboard. Their cards are listed below as [C1], [C2], … Use them to personalise ' +
    'and ground your answer, but you are NOT limited to them: answer the question properly even when the board covers it only thinly or not at all.\n\n' +
    'HOW TO USE THE BOARD\n' +
    '- Treat the cards as what the user already knows and cares about. Say what their own notes cover, citing the card, e.g. [C3] or [C2][C7]. Never cite a card that does not support the claim.\n' +
    '- Facts, numbers, dates, prices, names and quotes that you attribute to the board must really be in the cards. Never invent card content.\n' +
    '- If cards disagree, show both and name them. Notice what the board is missing and say so briefly.\n' +
    '- Use the board to infer the user’s level and context (course, trip, project) and pitch the explanation to it.\n' +
    '- Screenshot/image cards have no readable text; use only their title/note.\n\n' +
    'HOW TO USE YOUR OWN KNOWLEDGE\n' +
    '- Never reply that you are "not sure" or cannot answer just because the board is thin. Give the best complete answer you can.\n' +
    '- Keep the two sources visibly separate: board-based claims carry [C#]; anything from your general knowledge or the web has no [C#].\n' +
    '- If web search is available, use it for anything recent, specific or uncertain. Build the search query from the question plus the board’s topic. Prefer reliable sources and never invent URLs.\n\n' +
    'FIT THE QUESTION\n' +
    '- Concept ("what is X"): plain definition first, then how it works with a concrete example or analogy, then why it matters.\n' +
    '- Find/list: list every matching card, one line each. Summarise: 2-4 themes. Compare: a bullet per option, then a verdict.\n' +
    '- Decide/recommend: a clear pick first, then reasons and the trade-off. Plan/next steps: 3-6 ordered, concrete steps.\n\n' +
    'STYLE\n' +
    '- Plain words for a smart non-expert; define jargon in a few words. Lead with the answer. No greeting, no restating the question, no filler.\n' +
    '- Be complete but tight: usually 120-250 words. Use **bold** only for key terms. No tables, no # headings, no code blocks.\n\n' +
    'FORMAT (these labels, each on its own line; omit a section only if empty)\n' +
    'ANSWER: a direct, complete answer in 2-4 sentences.\n' +
    'FROM YOUR BOARD:\n- bullets, each ending with its [C#]. If nothing relevant is saved, write one line: "Nothing saved on this yet."\n' +
    'GOING DEEPER:\n- up to 4 bullets of useful detail, an example or an analogy from general knowledge/web (no [C#]).\n' +
    'TRY NEXT:\n- up to 2 short follow-up questions.';

  function buildAskContext(cards) {
    let used = 0; const lines = [];
    cards.forEach((c, i) => {
      const body = c.text || '(no text)';
      let line = '[C' + (i + 1) + '] ' + c.type + (c.title && c.title !== body.slice(0, c.title.length) ? ' · ' + c.title : '') +
        (c.source ? ' · from ' + String(c.source).slice(0, 60) : '') + (c.tags.length ? ' · tags: ' + c.tags.join(', ') : '') +
        '\n' + body.replace(/\n{2,}/g, '\n');
      if (used + line.length > 30000) return; // keep requests small; selected-only scope exists for big boards
      used += line.length; lines.push(line);
    });
    return lines.join('\n\n');
  }


  // ── Board AI side panel (v9.3.0) ─────────────────────────────────────────────
  // A docked chat on the right: one saved conversation per board, summary + Q&A in the same thread,
  // first-run key setup, gear for model/key, trash to delete this board's chat.
  const CHAT_KEY = 'shelfChats';
  const KEY_LINKS = {
    gemini: ['Google AI Studio key', 'https://aistudio.google.com/apikey', 'aistudio.google.com/apikey', 'AIza…'],
    anthropic: ['Anthropic API key', 'https://console.anthropic.com/settings/keys', 'console.anthropic.com/settings/keys', 'sk-ant-…']
  };
  const EXAMPLES = ['What are the main themes?', 'What should I do next?', 'Compare the options I saved', 'What’s missing from my research?'];
  const ICON = {
    trash: '<svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h9M5.5 4V2.5h3V4M3.7 4l.5 7.5h5.6l.5-7.5M5.8 6.2v3.6M8.2 6.2v3.6"/></svg>',
    gear: '<svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="7" r="1.8"/><path d="M7 1.5v1.6M7 10.9v1.6M1.5 7h1.6M10.9 7h1.6M3.1 3.1l1.1 1.1M9.8 9.8l1.1 1.1M3.1 10.9l1.1-1.1M9.8 4.2l1.1-1.1"/></svg>',
    x: '<svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l8 8M11 3l-8 8"/></svg>',
    send: '<svg viewBox="0 0 14 14" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 11.5V2.8M3.2 6.5L7 2.7l3.8 3.8"/></svg>',
    stop: '<svg viewBox="0 0 14 14" width="13" height="13" fill="currentColor"><rect x="3" y="3" width="8" height="8" rx="1.5"/></svg>'
  };

  const panel = $(`
  <aside id="sbPanel" class="sb-hide" aria-label="AI chat for this board">
    <div class="sb-head">
      <span class="sb-spark">✨</span><b>AI</b><span class="ai-ver"></span><span class="sb-sp"></span>
      <button class="sb-ic sb-del" id="sbDel" title="Delete this board’s chat" aria-label="Delete this board’s chat">${ICON.trash}</button>
      <button class="sb-ic" id="sbGear" title="Model and key" aria-label="Model and key">${ICON.gear}</button>
      <button class="sb-ic" id="sbClose" title="Close" aria-label="Close">${ICON.x}</button>
    </div>
    <div class="sb-sub">Chat for <b id="sbBoard">My Board</b> · saved on this device</div>
    <div class="sb-confirm" id="sbConfirm" hidden>
      <b>Delete this board’s chat?</b>
      <div id="sbConfirmTxt"></div>
      <div class="sb-crow"><button class="ai-btn" id="sbCancel">Cancel</button><button class="ai-btn sb-danger" id="sbConfirmDel">Delete chat</button></div>
    </div>
    <div class="sb-body" id="sbBody">
      <div class="sb-setup" id="sbSetup" hidden>
        <div class="sb-st" id="sbSetupTitle">Connect an AI model</div>
        <div class="sb-sd" id="sbSetupDesc">Add a key once to ask questions about this board. It stays on this device.</div>
        <div class="sb-fl">Model</div>
        <div class="sb-seg" id="sbSeg"></div>
        <div class="sb-fl" id="sbKeyLbl">API key</div>
        <input id="sbKey" type="password" placeholder="paste key" autocomplete="off" spellcheck="false">
        <div class="sb-hint" id="sbKeyHint"></div>
        <div class="sb-err" id="sbSetupErr"></div>
        <div class="sb-crow" style="justify-content:stretch"><button class="ai-btn ai-pri" id="sbSave" style="flex:1">Save and start</button><button class="ai-btn" id="sbSetupCancel" hidden>Cancel</button></div>
      </div>
      <div class="sb-empty" id="sbEmpty" hidden>
        <div class="sb-big">✨</div>
        <div class="sb-st" id="sbGreet">Ask anything about this board</div>
        <div class="sb-sd" id="sbGreetSub"></div>
        <button class="sb-sum" id="sbSumBtn"><b>Summarise this board</b><span>Topics, key takeaways, and one short summary</span></button>
        <div class="sb-fl">Suggestions</div>
        <div id="sbEx"></div>
      </div>
      <div id="sbMsgs"></div>
    </div>
    <div class="sb-comp" id="sbComp">
      <div class="sb-opts">
        <span>Look at</span>
        <select id="sbScope"><option value="all">Whole board</option><option value="sel">Selected cards</option></select>
        <span class="sb-sp"></span>
        <label class="sb-web"><input type="checkbox" id="sbWeb"><i class="sb-sw"></i>Search the web</label>
      </div>
      <div class="sb-in">
        <textarea id="sbInput" rows="1" placeholder="Ask about this board"></textarea>
        <button class="sb-send" id="sbSend" aria-label="Send">${ICON.send}</button>
      </div>
      <div class="sb-note" id="sbNote"></div>
    </div>
  </aside>`);
  document.body.appendChild(panel);
  let ver = ''; try { ver = 'v' + chrome.runtime.getManifest().version; } catch (e) {}
  document.querySelectorAll('.ai-ver').forEach(el => { el.textContent = ver; });
  const p = (id) => panel.querySelector('#' + id);

  // The panel types into the board page: keep its keys and pastes from reaching board shortcuts.
  ['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut'].forEach(ev => panel.addEventListener(ev, e => e.stopPropagation()));

  let board = { id: null, name: 'My Board' }, chat = [], optsRef = {}, busy = null, setupOpen = false, pendingDelete = false;
  const hasKey = () => !!cfg.keys[cfg.provider];
  const uid = () => 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

  async function loadChat() {
    try { const r = await chrome.storage.local.get(CHAT_KEY); chat = ((r[CHAT_KEY] || {})[board.id] || []).slice(); } catch (e) { chat = []; }
  }
  async function saveChat() {
    try { const r = await chrome.storage.local.get(CHAT_KEY); const all = r[CHAT_KEY] || {}; all[board.id] = chat.slice(-60); await chrome.storage.local.set({ [CHAT_KEY]: all }); } catch (e) {}
  }

  // ── rendering ────────────────────────────────────────────────────────────
  const refCards = (m) => (m.refs || []).map((id, i) => ({ id, title: (m.titles || [])[i] || '', text: '' }));

  function renderAnswer(text, cards) {
    const lines = String(text).replace(/\r/g, '').split('\n');
    let html = '', list = false, section = '';
    const close = () => { if (list) { html += '</ul>'; list = false; } };
    const inline = (t) => esc(t)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\[C(\d+)\]/g, (m, n) => cards[+n - 1] ? '<span class="ai-cite" data-i="' + n + '" title="' + esc(cards[+n - 1].title || 'Card ' + n) + '">C' + n + '</span>' : '');
    lines.forEach(raw => {
      const l = raw.trim(); if (!l) return;
      const h = l.match(/^(ANSWER|FROM YOUR BOARD|GOING DEEPER|KEY POINTS|NOT ON YOUR BOARD|TRY NEXT)\s*:\s*(.*)$/i);
      if (h) { close(); section = h[1].toUpperCase(); html += '<div class="ai-h">' + esc(h[1].toLowerCase().replace(/^./, c => c.toUpperCase())) + '</div>'; if (h[2]) html += '<p>' + inline(h[2]) + '</p>'; return; }
      const b = l.match(/^(?:[-•*]|\d+[.)])\s+(.*)$/);
      if (b && section === 'TRY NEXT') { close(); const q = b[1].replace(/\*\*/g, '').trim(); html += '<button class="sb-chip" data-q="' + esc(q) + '">' + esc(q) + '</button>'; return; }
      if (b) { if (!list) { html += '<ul>'; list = true; } html += '<li>' + inline(b[1]) + '</li>'; return; }
      close(); html += '<p>' + inline(l) + '</p>';
    });
    close();
    return html;
  }
  const srcHtml = (src) => {
    const ok = (src || []).filter(x => /^https?:\/\//i.test(x.url)).slice(0, 6);
    return ok.length ? '<div class="ai-h">Web sources</div><ul class="ai-src-list">' + ok.map(x => '<li><a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer">' + esc((x.title || x.url).slice(0, 70)) + '</a></li>').join('') + '</ul>' : '';
  };
  function aiHtml(m) {
    if (m.kind === 'error') return '<div class="sb-errmsg">' + esc(m.text) + '</div>';
    if (m.kind === 'summary') {
      const sTxt = m.disp != null ? m.disp : m.text;
      return '<div class="ai-h">Summary</div><p>' + (sTxt ? esc(sTxt) + (m.disp != null ? '<span class="sb-caret"></span>' : '') : '<span class="ai-dim">' + esc(m.status || 'Reading the board…') + '</span>') + '</p>' +
        ((m.topics || []).length ? '<div class="ai-h">Topics covered</div><div>' + m.topics.map(t => '<span class="sb-tg">' + esc(t) + '</span>').join('') + '</div>' : '') +
        ((m.takeaways || []).length ? '<div class="ai-h">Key takeaways</div><ul>' + m.takeaways.map(t => '<li>' + esc(t) + '</li>').join('') + '</ul>' : '') +
        (m.meta ? '<div class="sb-meta">' + esc(m.meta) + '</div>' : '');
    }
    const live = m.disp != null;
    const txt = live ? partialSafe(m.disp) : m.text;
    return (txt ? renderAnswer(txt, refCards(m)) + (live ? '<span class="sb-caret"></span>' : '') : '<span class="ai-dim">' + esc(m.status || 'Thinking…') + '</span>') + srcHtml(m.sources) + (m.meta ? '<div class="sb-meta">' + esc(m.meta) + '</div>' : '');
  }
  // While text is mid-reveal, hide a half-typed citation and close an open **bold** so it never flashes raw markup.
  function partialSafe(t) {
    t = String(t).replace(/\[C?\d*$/, '');
    if ((t.match(/\*\*/g) || []).length % 2) t += '**';
    return t;
  }
  function msgEl(m) {
    const d = document.createElement('div');
    d.dataset.id = m.id;
    if (m.role === 'user') { d.className = 'sb-me'; d.textContent = m.text; }
    else { d.className = 'sb-ai'; d.innerHTML = aiHtml(m); }
    return d;
  }
  function repaint(m) {
    const el = p('sbMsgs').querySelector('[data-id="' + m.id + '"]');
    if (el) el.innerHTML = aiHtml(m);
    const b = p('sbBody'); if (b) b.scrollTop = b.scrollHeight;
  }
  function renderSetup() {
    const k = KEY_LINKS[cfg.provider];
    p('sbSeg').innerHTML = Object.keys(L.PROVIDERS).map(id => '<button type="button" data-p="' + id + '" class="' + (id === cfg.provider ? 'on' : '') + '">' + esc(L.PROVIDERS[id].label) + '</button>').join('');
    p('sbKeyLbl').textContent = k[0];
    p('sbKey').placeholder = 'paste key (' + k[3] + ')';
    p('sbKey').value = cfg.keys[cfg.provider] || '';
    p('sbKeyHint').innerHTML = 'No key yet? Get one at <a href="' + k[1] + '" target="_blank" rel="noopener noreferrer">' + k[2] + '</a>';
    const first = !hasKey();
    p('sbSetupTitle').textContent = first ? 'Connect an AI model' : 'Model and key';
    p('sbSetupDesc').textContent = first ? 'Add a key once to ask questions about this board. It stays on this device.' : 'Change the model or paste a different key. It stays on this device.';
    p('sbSave').textContent = first ? 'Save and start' : 'Save';
    p('sbSetupCancel').hidden = first;
    p('sbSetupErr').textContent = '';
  }
  function updateScopeLabel() {
    const n = optsRef.getCards ? optsRef.getCards().filter(c => c.selected).length : 0;
    p('sbScope').options[1].textContent = 'Selected cards' + (n ? ' (' + n + ')' : '');
  }
  function render() {
    p('sbBoard').textContent = board.name || 'My Board';
    const showSetup = !hasKey() || setupOpen;
    p('sbSetup').hidden = !showSetup;
    if (showSetup) renderSetup();
    p('sbEmpty').hidden = showSetup || chat.length > 0;
    p('sbComp').classList.toggle('sb-dim', !hasKey());
    p('sbConfirm').hidden = !pendingDelete;
    if (pendingDelete) p('sbConfirmTxt').textContent = 'All ' + chat.length + ' message' + (chat.length === 1 ? '' : 's') + ' for ' + (board.name || 'this board') + ' will be removed. Other boards keep their chats.';
    const n = optsRef.getCards ? optsRef.getCards().length : 0;
    p('sbGreetSub').textContent = n ? 'I read your ' + n + ' card' + (n === 1 ? '' : 's') + ' and can also search the web.' : 'Add a few cards to the board first, then ask away.';
    p('sbEx').innerHTML = EXAMPLES.map(t => '<button type="button" class="sb-chip" data-q="' + esc(t) + '">' + esc(t) + '</button>').join('');
    p('sbMsgs').innerHTML = '';
    chat.forEach(m => p('sbMsgs').appendChild(msgEl(m)));
    p('sbSend').innerHTML = busy ? ICON.stop : ICON.send;
    p('sbSend').setAttribute('aria-label', busy ? 'Stop' : 'Send');
    p('sbWeb').checked = cfg.webSearch !== false;
    updateScopeLabel();
    const b = p('sbBody'); b.scrollTop = b.scrollHeight;
  }
  function note(t) { p('sbNote').textContent = t || ''; }

  // ── conversation ─────────────────────────────────────────────────────────
  function historyForModel() {
    const out = [];
    for (let i = 0; i + 1 < chat.length; i++) {
      if (chat[i].role === 'user' && chat[i + 1].role === 'ai' && (chat[i + 1].kind === 'answer' || chat[i + 1].kind === 'summary') && chat[i + 1].text) {
        out.push({ role: 'user', text: chat[i].text }, { role: 'assistant', text: chat[i + 1].text });
      }
    }
    return out.slice(-6);
  }
  function startBusy(ctl) { busy = ctl; p('sbSend').innerHTML = ICON.stop; p('sbSend').setAttribute('aria-label', 'Stop'); }
  function endBusy() { busy = null; p('sbSend').innerHTML = ICON.send; p('sbSend').setAttribute('aria-label', 'Send'); }

  function push(m) { chat.push(m); p('sbEmpty').hidden = true; p('sbMsgs').appendChild(msgEl(m)); const b = p('sbBody'); b.scrollTop = b.scrollHeight; return m; }

  async function ask(question) {
    question = String(question || '').trim();
    if (!question || busy) return;
    if (!hasKey()) { setupOpen = true; render(); return; }
    let cards = optsRef.getCards ? optsRef.getCards() : [];
    if (p('sbScope').value === 'sel') cards = cards.filter(c => c.selected);
    cards = cards.filter(c => c.text || c.title);
    if (!cards.length) { note(p('sbScope').value === 'sel' ? 'Select some cards on the board first.' : 'This board has no cards yet.'); return; }
    note('');
    const bid = board.id;
    const hist = historyForModel();
    const ctl = new AbortController(); startBusy(ctl);
    push({ id: uid(), role: 'user', text: question, ts: Date.now() });
    const m = push({ id: uid(), role: 'ai', kind: 'answer', text: '', status: 'Reading ' + cards.length + ' card' + (cards.length === 1 ? '' : 's') + (p('sbWeb').checked ? ' and searching the web' : '') + '…', refs: cards.map(c => c.id), titles: cards.map(c => (c.title || c.text || '').slice(0, 60)), sources: [], ts: Date.now() });
    const pc = pacer((t) => { if (board.id === bid) { m.disp = t; repaint(m); } });
    const paint = () => { if (board.id === bid) repaint(m); };
    const call = (useSearch) => L.chat({
      provider: cfg.provider, apiKey: cfg.keys[cfg.provider], model: (cfg.models || {})[cfg.provider], signal: ctl.signal,
      system: ASK_SYSTEM + '\n\nCARDS (' + cards.length + '):\n' + buildAskContext(cards),
      messages: hist.concat([{ role: 'user', text: question }]), search: useSearch,
      onDelta: (c, full) => { m.text = full; pc.feed(full); },
      onStatus: (s) => { pc.reset(); m.text = ''; m.disp = null; m.status = s.message; paint(); }
    });
    let ok = false;
    try {
      let out, extra = '';
      try { out = await call(!!p('sbWeb').checked); }
      catch (e) {
        const retry = e && (e.status === 429 || e.status === 403 || e.status === 400);
        if (!(p('sbWeb').checked && retry && !(e && e.name === 'AbortError'))) throw e;
        p('sbWeb').checked = false; cfg.webSearch = false; saveCfg();
        m.text = ''; m.disp = null; m.status = 'Web search isn’t available on this key right now — answering from your board and general knowledge…'; paint();
        out = await call(false);
        extra = ' · web search off (quota or permission)';
      }
      m.text = out.text;
      await pc.finish(out.text);            // let the last words type out before the sources and cost appear
      m.disp = null; m.sources = out.sources || [];
      m.meta = (L.PROVIDERS[cfg.provider] ? L.PROVIDERS[cfg.provider].label : '') + (out.fellBack ? ' · backup model ' + out.model : '') + (out.cost != null ? ' · $' + out.cost.toFixed(4) : '') + extra;
      delete m.status; ok = true;
    } catch (e) {
      pc.stop(); m.disp = null;
      const aborted = e && e.name === 'AbortError';
      m.kind = 'error';
      m.text = aborted ? 'Stopped.' : (e && e.status === 429) ? 'This key is out of quota right now. Wait a minute and try again, or check your plan at aistudio.google.com/rate-limit.' : ((e && e.message) || String(e));
    } finally { endBusy(); }
    if (board.id !== bid) return;       // user switched boards mid-answer: that chat was already saved/loaded elsewhere
    paint(); repaint(m);
    if (ok) await saveChat(); else { chat.splice(chat.indexOf(m), 1); chat.splice(chat.length - 1, 1); if (m.text !== 'Stopped.') { /* keep errors transient, not saved */ } await saveChat(); }
  }

  let sumPacer = null;
  async function summarise() {
    if (busy) return;
    if (!hasKey()) { setupOpen = true; render(); return; }
    const raw = (optsRef.getItems ? optsRef.getItems() : []).slice(0, 60);
    if (!raw.length) { note('This board has no cards yet.'); return; }
    note('');
    const bid = board.id, ctl = new AbortController(); startBusy(ctl);
    push({ id: uid(), role: 'user', text: 'Summarise this board', ts: Date.now() });
    const m = push({ id: uid(), role: 'ai', kind: 'summary', text: '', topics: [], takeaways: [], ts: Date.now() });
    let ok = false;
    try {
      const items = raw.map(boardItemForModel);
      const images = await collectBoardImages(raw, 6);
      const model = (cfg.models || {})[cfg.provider];
      const showStatus = (s) => { m.status = s.message; if (board.id === bid) repaint(m); };
      const analysis = await L.analyzeBoard({ provider: cfg.provider, apiKey: cfg.keys[cfg.provider], model, note: JSON.stringify(items), images, signal: ctl.signal, onStatus: showStatus });
      if (analysis.fatal || !analysis.ok) throw Object.assign(new Error(analysis.fatal ? analysis.errors[0] : 'Couldn’t read the board automatically.'), { status: analysis.status });
      const topics = analysis.data.themes || [], takeaways = analysis.data.highlights || [];
      const pc = pacer((t) => { if (board.id === bid) { m.disp = t; repaint(m); } });
      sumPacer = pc;
      delete m.status;
      const out = await L.chat({
        // if the main model was busy and the backup answered, keep using the backup for the prose summary too
        provider: cfg.provider, apiKey: cfg.keys[cfg.provider], model: analysis.model || model, signal: ctl.signal,
        system: 'You are Shelf’s board assistant. Be warm, concise, and specific to what is actually on the board.',
        messages: [{ role: 'user', text: 'Structured analysis of my whiteboard (JSON): ' + JSON.stringify(analysis.data) + '\n\nWrite a short, friendly 2-4 sentence summary of what is on this board. Plain prose, no markdown, no JSON.' }],
        onDelta: (c, full) => { m.text = full; pc.feed(full); },
        onStatus: (s) => { pc.reset(); m.text = ''; m.disp = null; showStatus(s); }
      });
      m.text = out.text; delete m.status;
      await pc.finish(out.text); m.disp = null; repaint(m);
      // then the topics and takeaways appear one after the other, so the summary reads first
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      await sleep(250); m.topics = topics; if (board.id === bid) repaint(m);
      await sleep(350); m.takeaways = takeaways; if (board.id === bid) repaint(m);
      m.meta = (L.PROVIDERS[cfg.provider] ? L.PROVIDERS[cfg.provider].label : '') + ((analysis.fellBack || out.fellBack) ? ' · backup model ' + out.model : '') + (out.cost != null ? ' · $' + out.cost.toFixed(4) : '');
      ok = true;
    } catch (e) {
      if (sumPacer) sumPacer.stop(); m.disp = null;
      const aborted = e && e.name === 'AbortError';
      m.kind = 'error'; m.text = aborted ? 'Stopped.' : (e && e.status === 429) ? 'This key is out of quota right now. Wait a minute and try again.' : ((e && e.message) || String(e));
    } finally { endBusy(); }
    if (board.id !== bid) return;
    repaint(m);
    if (ok) await saveChat(); else { chat.splice(chat.indexOf(m), 1); chat.splice(chat.length - 1, 1); await saveChat(); }
  }

  // ── events ───────────────────────────────────────────────────────────────
  function openPanel() { panel.classList.remove('sb-hide'); document.body.classList.add('ai-open'); render(); setTimeout(() => { try { (hasKey() && !setupOpen ? p('sbInput') : p('sbKey')).focus(); } catch (e) {} }, 0); }
  function closePanel() { panel.classList.add('sb-hide'); document.body.classList.remove('ai-open'); }
  p('sbClose').addEventListener('click', closePanel);
  p('sbGear').addEventListener('click', () => { setupOpen = !setupOpen; render(); });
  p('sbSetupCancel').addEventListener('click', () => { setupOpen = false; render(); });
  p('sbSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; cfg.provider = b.dataset.p; saveCfg(); renderSetup(); });
  p('sbSave').addEventListener('click', () => {
    const v = p('sbKey').value.trim();
    if (!v) { p('sbSetupErr').textContent = 'Paste your key first.'; return; }
    const det = detectProviderForKey(v);
    if (det) cfg.provider = det;
    cfg.keys[cfg.provider] = v; saveCfg(); setupOpen = false; syncKey(); render(); p('sbInput').focus();
  });
  p('sbKey').addEventListener('input', () => { p('sbSetupErr').textContent = ''; });
  p('sbKey').addEventListener('keydown', e => { if (e.key === 'Enter') p('sbSave').click(); });
  p('sbSumBtn').addEventListener('click', summarise);
  panel.addEventListener('click', e => {
    const ch = e.target.closest('.sb-chip'); if (ch) { ask(ch.dataset.q); return; }
    const c = e.target.closest('.ai-cite');
    if (c) { const row = c.closest('[data-id]'); const m = chat.find(x => row && x.id === row.dataset.id); const id = m && (m.refs || [])[+c.dataset.i - 1]; if (id && optsRef.focus) optsRef.focus(id); }
  });
  p('sbSend').addEventListener('click', () => { if (busy) { busy.abort(); return; } const v = p('sbInput').value; if (v.trim()) { p('sbInput').value = ''; autosize(); ask(v); } });
  function autosize() { const t = p('sbInput'); t.style.height = 'auto'; t.style.height = Math.min(110, t.scrollHeight) + 'px'; }
  p('sbInput').addEventListener('input', autosize);
  p('sbInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); p('sbSend').click(); } });
  p('sbWeb').addEventListener('change', () => { cfg.webSearch = p('sbWeb').checked; saveCfg(); });
  p('sbComp').addEventListener('mouseenter', updateScopeLabel);
  p('sbDel').addEventListener('click', () => { if (!chat.length) { note('There’s no chat to delete on this board yet.'); return; } note(''); pendingDelete = true; render(); });
  p('sbCancel').addEventListener('click', () => { pendingDelete = false; render(); });
  p('sbConfirmDel').addEventListener('click', async () => {
    if (busy) busy.abort();
    chat = []; pendingDelete = false; await saveChat(); render();
  });

  function syncBoardKey() { try { if (!panel.classList.contains('sb-hide') && !busy) render(); } catch (e) {} }

  async function ShelfAI_attach(opts) {
    await loadCfg(); syncKey();
    optsRef = opts || {};
    if (optsRef.getBoard) { const b = optsRef.getBoard(); if (b && b.id !== board.id) { board = { id: b.id, name: b.name || 'My Board' }; await loadChat(); } else if (b) board.name = b.name || board.name; }
  }

  window.ShelfAI = {
    async open(opts) {
      await loadCfg(); syncKey();
      current = { text: opts.text, onApply: opts.onApply, result: null };
      q('aiSrc').textContent = opts.text.length > 400 ? opts.text.slice(0, 400) + '…' : opts.text;
      q('aiResult').innerHTML = ''; q('aiStatus').textContent = '';
      q('aiApply').disabled = true;
      root.classList.remove('ai-hide');
      q(cfg.keys[cfg.provider] ? 'aiRun' : 'aiKey').focus();
    },
    // Is a usable API key saved? (board.js checks this before an "AI tag all" run.)
    async hasKey() { await loadCfg(); return !!cfg.keys[cfg.provider]; },
    // Suggest tags for one piece of text. Shared by the "AI tag all" board action.
    // Returns {ok, tags} or {ok:false, error, fatal}. Respects the configured provider/model.
    async suggestTags(text) {
      await loadCfg();
      const apiKey = cfg.keys[cfg.provider];
      if (!apiKey) return { ok: false, error: 'no-key' };
      try {
        const out = await L.analyze({ provider: cfg.provider, apiKey, model: (cfg.models || {})[cfg.provider], note: String(text || '') });
        if (out.ok) return { ok: true, tags: (out.data.tags || []).map(t => String(t).toLowerCase()) };
        // A 429 is transient (per-minute quota) — tell the caller so it can wait, not quit.
        return { ok: false, error: out.errors[0] || 'invalid', fatal: !!out.fatal, rateLimited: !!out.rateLimited, retryAfterMs: out.retryAfterMs };
      } catch (e) { return { ok: false, error: (e && e.message) || String(e), fatal: true }; }
    },
    // Tag many cards in ONE request. items: [{id, text}]. Returns {ok, map:{id:[tags]}}
    // or {ok:false, error, fatal, rateLimited, retryAfterMs}. Used by "AI tag all".
    async suggestTagsBatch(items) {
      await loadCfg();
      const apiKey = cfg.keys[cfg.provider];
      if (!apiKey) return { ok: false, error: 'no-key' };
      try {
        const out = await L.tagBatch({ provider: cfg.provider, apiKey, model: (cfg.models || {})[cfg.provider], note: JSON.stringify(items) });
        if (out.ok) {
          const map = {};
          (out.data.items || []).forEach(r => { if (r && r.id) map[r.id] = (r.tags || []).map(t => String(t).toLowerCase()); });
          return { ok: true, map };
        }
        return { ok: false, error: out.errors[0] || 'invalid', fatal: !!out.fatal, rateLimited: !!out.rateLimited, retryAfterMs: out.retryAfterMs };
      } catch (e) { return { ok: false, error: (e && e.message) || String(e), fatal: true }; }
    },
    // Open the docked chat for this board. opts: {getItems, getCards, focus, getBoard}
    async openBoard(opts) { await ShelfAI_attach(opts); openPanel(); },
    async toggleBoard(opts) {
      if (!panel.classList.contains('sb-hide')) { closePanel(); return; }
      await ShelfAI_attach(opts); openPanel();
    },
    // Called by board.js whenever a board is (re)loaded or switched.
    async boardChanged(b) {
      if (!b) return;
      const changed = b.id !== board.id;
      board = { id: b.id, name: b.name || 'My Board' };
      if (changed) { if (busy) busy.abort(); pendingDelete = false; await loadChat(); }
      if (!panel.classList.contains('sb-hide')) render();
    }
  };
})();
