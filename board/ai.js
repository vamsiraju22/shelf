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
        provider: cfg.provider, apiKey, model: (cfg.models || {})[cfg.provider], note: current.text, signal: ctrl.signal
      });
      if (out.ok) {
        current.result = out.data;
        q('aiStatus').textContent = '';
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

  // ── Board-level AI panel: the API key lives here too, plus a whole-board summary + Q&A ──────
  // Flow: collect the board's items as JSON → analyzeBoard() validates a BOARD_SCHEMA read of them
  // (themes, highlights, overview) → only once that's validated does chat() stream a prose summary,
  // grounded in that JSON, token by token. Follow-up questions reuse the same grounded conversation.
  const root2 = $(`
  <div id="aiBoardModal" class="ai-hide">
    <div class="ai-box" role="dialog" aria-label="Board AI">
      <div class="ai-head"><b>✨ AI</b><span class="ai-ver"></span><span class="ai-sp"></span><button class="ai-x" id="abClose" aria-label="Close">✕</button></div>
      <div class="ai-row">
        <label>Model
          <select id="abProv"></select>
        </label>
        <label class="ai-grow">API key <span class="ai-dim">(stored only on this device)</span>
          <input id="abKey" type="password" placeholder="paste key" autocomplete="off" spellcheck="false">
        </label>
      </div>
      <div class="ai-foot" style="margin-top:0">
        <button class="ai-btn ai-pri" id="abSummarizeBtn">Summarise this board</button>
        <span id="abStatus" class="ai-dim"></span>
      </div>
      <div class="ai-lbl">Summary</div>
      <div class="ai-prose" id="abSummary"></div>
      <div class="ai-lbl" id="abTopicsLbl" style="display:none">Topics covered</div>
      <div class="ai-chips" id="abChips"></div>
      <div class="ai-lbl" id="abTakeLbl" style="display:none">Key takeaways <span class="ai-dim">— the main points from your cards</span></div>
      <ul class="ai-card" id="abHighlights" style="display:none"></ul>
      <div class="ai-sep"></div>
      <div class="ai-lbl">Ask a question about this board</div>
      <div class="ai-scope">Look at <select id="abScope"><option value="all">the whole board</option><option value="sel">only selected cards</option></select><span id="abScopeInfo" class="ai-dim"></span><span class="ai-sp"></span><label class="ai-web"><input type="checkbox" id="abWeb"> Search the web</label></div>
      <div class="ai-log" id="abLog"></div>
      <div class="ai-ask-row">
        <input id="abAskInput" placeholder="e.g. what have I saved about budgets?" autocomplete="off">
        <button class="ai-btn" id="abAskBtn">Ask</button>
      </div>
      <div class="ai-ex" id="abEx"></div>
    </div>
  </div>`);
  document.body.appendChild(root2);
  // Show which build is running, so a stale or wrong copy is obvious at a glance.
  let ver = ''; try { ver = 'v' + chrome.runtime.getManifest().version; } catch (e) {}
  document.querySelectorAll('.ai-ver').forEach(el => { el.textContent = ver; });
  const q2 = (id) => root2.querySelector('#' + id);

  Object.keys(L.PROVIDERS).forEach(k => { const o = document.createElement('option'); o.value = k; o.textContent = L.PROVIDERS[k].label; q2('abProv').appendChild(o); });
  function syncBoardKey() {
    q2('abProv').value = cfg.provider;
    q2('abKey').value = cfg.keys[cfg.provider] || '';
    q2('abKey').placeholder = keyPlaceholder();
  }
  q2('abProv').addEventListener('change', () => { cfg.provider = q2('abProv').value; syncKey(); syncBoardKey(); saveCfg(); });
  q2('abKey').addEventListener('input', () => applyKeyInput(q2('abKey')));
  q2('abKey').addEventListener('change', () => applyKeyInput(q2('abKey')));

  let boardGetItems = null, boardGetCards = null, boardFocus = null, boardCtx = null, boardChat = [];
  function closeBoard() { if (boardCtrl) { boardCtrl.abort(); boardCtrl = null; } root2.classList.add('ai-hide'); }
  q2('abClose').addEventListener('click', closeBoard);
  root2.addEventListener('mousedown', e => { if (e.target === root2) closeBoard(); });
  root2.addEventListener('keydown', e => { if (e.key === 'Escape') closeBoard(); e.stopPropagation(); });

  q2('abSummarizeBtn').addEventListener('click', async () => {
    applyKeyInput(q2('abKey'));
    const apiKey = cfg.keys[cfg.provider];
    if (!apiKey) { q2('abStatus').textContent = '— add an API key first'; return; }
    const raw = (boardGetItems ? boardGetItems() : []).slice(0, 60);
    const items = raw.map(boardItemForModel);
    if (!items.length) { q2('abStatus').textContent = '— nothing on this board yet'; return; }
    if (boardCtrl) boardCtrl.abort();
    boardCtrl = new AbortController();
    q2('abSummarizeBtn').disabled = true;
    q2('abSummary').textContent = ''; q2('abChips').innerHTML = ''; q2('abHighlights').innerHTML = ''; q2('abHighlights').style.display = 'none'; q2('abTopicsLbl').style.display = 'none'; q2('abTakeLbl').style.display = 'none'; q2('abLog').innerHTML = '';
    q2('abStatus').textContent = '— reading the board…';
    // Collect a few actual screenshots so the model can SEE them, not just their titles.
    const images = await collectBoardImages(raw, 6);
    if (images.length) q2('abStatus').textContent = '— reading the board + ' + images.length + ' image' + (images.length === 1 ? '' : 's') + '…';
    const model = (cfg.models || {})[cfg.provider];
    let analysis;
    try {
      analysis = await L.analyzeBoard({
        provider: cfg.provider, apiKey, model, note: JSON.stringify(items), images, signal: boardCtrl.signal,
        onAttempt: (n) => { if (n > 1) q2('abStatus').textContent = '— retrying (attempt ' + n + ')…'; }
      });
    } catch (e) {
      q2('abSummarizeBtn').disabled = false;
      q2('abStatus').textContent = e && e.name === 'AbortError' ? '— stopped' : '— ' + ((e && e.message) || e);
      return;
    }
    if (analysis.fatal) { q2('abSummarizeBtn').disabled = false; q2('abStatus').textContent = '— ' + analysis.errors[0]; return; }
    if (!analysis.ok) { // exhausted retries: hand off to the person, with a plain local fallback
      q2('abSummarizeBtn').disabled = false;
      const byType = {}; items.forEach(i => { byType[i.type] = (byType[i.type] || 0) + 1; });
      q2('abStatus').textContent = '— couldn’t read the board automatically, so here’s a plain count instead';
      q2('abSummary').textContent = items.length + ' item(s): ' + Object.entries(byType).map(([t, n]) => n + ' ' + t).join(', ');
      return;
    }
    boardCtx = analysis.data;
    boardChat = [{ role: 'user', text:
      'Structured analysis of my whiteboard (JSON): ' + JSON.stringify(boardCtx) +
      '\n\nWrite a short, friendly 2-4 sentence summary of what is on this board. Plain prose, no markdown, no JSON.' }];
    q2('abChips').innerHTML = boardCtx.themes.map(t => '<span>' + esc(t) + '</span>').join('');
    q2('abTopicsLbl').style.display = ''; q2('abTakeLbl').style.display = ''; q2('abHighlights').style.display = ''; q2('abHighlights').innerHTML = boardCtx.highlights.map(h => '<li>' + esc(h) + '</li>').join('');
    q2('abStatus').textContent = '— streaming summary…';
    const tw = typewriter(q2('abSummary'), { scroll: true });
    try {
      const out = await L.chat({
        provider: cfg.provider, apiKey, model, signal: boardCtrl.signal,
        system: 'You are Shelf’s board assistant. Be warm, concise, and specific to what is actually on the board.',
        messages: boardChat,
        onDelta: (c, full) => { tw.feed(full); }
      });
      await tw.finish(out.text);          // let the last letters land before we say "done"
      boardChat.push({ role: 'assistant', text: out.text });
      q2('abStatus').textContent = '— done ✓' + (out.cost != null ? ' · $' + out.cost.toFixed(5) : '');
    } catch (e) {
      tw.stop();
      q2('abStatus').textContent = e && e.name === 'AbortError' ? '— stopped' : '— ' + ((e && e.message) || e);
    } finally {
      q2('abSummarizeBtn').disabled = false;
      boardCtrl = null;
    }
  });

  // ── Ask the board ───────────────────────────────────────────────────────────
  // The model reads the real cards (numbered C1, C2, …), not a lossy summary, and answers in a
  // fixed, skimmable layout with clickable [C#] citations that jump to the card on the canvas.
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

  // Tiny safe renderer for the fixed answer layout (escapes first, then adds structure).
  function renderAnswer(text, cards, onCite) {
    const lines = String(text).replace(/\r/g, '').split('\n');
    let html = '', list = null;
    const close = () => { if (list) { html += '</ul>'; list = null; } };
    const inline = (t) => esc(t)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\[C(\d+)\]/g, (m, n) => cards[+n - 1] ? '<span class="ai-cite" data-i="' + n + '" title="' + esc(cards[+n - 1].title || cards[+n - 1].text.slice(0, 60)) + '">C' + n + '</span>' : m);
    lines.forEach(raw => {
      const l = raw.trim(); if (!l) return;
      const h = l.match(/^(ANSWER|FROM YOUR BOARD|GOING DEEPER|KEY POINTS|NOT ON YOUR BOARD|TRY NEXT)\s*:\s*(.*)$/i);
      if (h) { close(); html += '<div class="ai-h">' + esc(h[1].toLowerCase().replace(/^./, c => c.toUpperCase())) + '</div>'; if (h[2]) html += '<p>' + inline(h[2]) + '</p>'; return; }
      const b = l.match(/^(?:[-•*]|\d+[.)])\s+(.*)$/);
      if (b) { if (!list) { html += '<ul>'; list = true; } html += '<li>' + inline(b[1]) + '</li>'; return; }
      close(); html += '<p>' + inline(l) + '</p>';
    });
    close();
    return html;
  }

  const EXAMPLES = ['What are the main themes?', 'What should I do next?', 'Compare the options I saved', 'What’s missing from my research?'];
  q2('abEx').innerHTML = EXAMPLES.map(t => '<button type="button">' + esc(t) + '</button>').join('');
  q2('abEx').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { q2('abAskInput').value = b.textContent; askBoard(); } });
  q2('abLog').addEventListener('click', e => { const c = e.target.closest('.ai-cite'); if (c && boardFocus) { const cd = (c.closest('[data-cards]') || {}).__cards; if (cd && cd[+c.dataset.i - 1]) boardFocus(cd[+c.dataset.i - 1].id); } });

  q2('abWeb').addEventListener('change', () => { cfg.webSearch = q2('abWeb').checked; saveCfg(); });
  const srcHtml = (src) => src && src.length
    ? '<div class="ai-h">Web sources</div><ul class="ai-src-list">' + src.slice(0, 6).filter(x => /^https?:\/\//i.test(x.url)).map(x => '<li><a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer">' + esc((x.title || x.url).slice(0, 70)) + '</a></li>').join('') + '</ul>'
    : '';
  let qaChat = [];
  async function askBoard() {
    const question = q2('abAskInput').value.trim();
    if (!question) return;
    applyKeyInput(q2('abKey'));
    const apiKey = cfg.keys[cfg.provider];
    if (!apiKey) { q2('abStatus').textContent = '— add an API key first'; return; }
    let cards = boardGetCards ? boardGetCards() : [];
    if (q2('abScope').value === 'sel') cards = cards.filter(c => c.selected);
    cards = cards.filter(c => c.text || c.title);
    if (!cards.length) { q2('abStatus').textContent = q2('abScope').value === 'sel' ? '— select some cards first' : '— nothing on this board yet'; return; }
    if (boardCtrl) boardCtrl.abort();
    boardCtrl = new AbortController();
    q2('abAskInput').value = ''; q2('abAskBtn').disabled = true;
    const row = document.createElement('div');
    row.__cards = cards; row.setAttribute('data-cards', '1');
    row.innerHTML = '<div class="ai-qa-q">' + esc(question) + '</div><div class="ai-qa-a ai-md"><span class="ai-dim">Reading ' + cards.length + ' card' + (cards.length === 1 ? '' : 's') + '…</span></div>';
    q2('abLog').appendChild(row);
    const ansEl = row.querySelector('.ai-qa-a');
    qaChat.push({ role: 'user', text: question });
    let pending = false, latest = '';
    let srcs = [];
    const paint = () => { pending = false; ansEl.innerHTML = renderAnswer(latest, cards) + srcHtml(srcs); if (ansEl.scrollIntoView) ansEl.scrollIntoView({ block: 'nearest' }); };
    const callAsk = (useSearch) => L.chat({
      provider: cfg.provider, apiKey, model: (cfg.models || {})[cfg.provider], signal: boardCtrl.signal,
      system: ASK_SYSTEM + '\n\nCARDS (' + cards.length + '):\n' + buildAskContext(cards),
      messages: qaChat.slice(-8), search: useSearch,
      onDelta: (c, full) => { latest = full; if (!pending) { pending = true; requestAnimationFrame(paint); } }
    });
    let note = '';
    try {
      let out;
      try {
        out = await callAsk(!!q2('abWeb').checked);
      } catch (e) {
        // Web search has its own (often tiny or zero) quota on free keys. A 429/403/400 with search on
        // should not kill the answer: retry once from the board + the model's own knowledge.
        const retryable = e && (e.status === 429 || e.status === 403 || e.status === 400);
        if (!(q2('abWeb').checked && retryable && !(e && e.name === 'AbortError'))) throw e;
        q2('abWeb').checked = false; cfg.webSearch = false; saveCfg();
        latest = ''; ansEl.innerHTML = '<span class="ai-dim">Web search isn’t available on this key right now — answering from your board and general knowledge…</span>';
        out = await callAsk(false);
        note = ' · web search off (quota/permission); tick “Search the web” to retry later';
      }
      latest = out.text; srcs = out.sources || []; paint();
      qaChat.push({ role: 'assistant', text: out.text });
      q2('abStatus').textContent = (out.cost != null ? '— $' + out.cost.toFixed(5) : '') + note;
    } catch (e) {
      qaChat.pop();
      const quota = e && e.status === 429;
      ansEl.textContent = e && e.name === 'AbortError' ? '— stopped'
        : quota ? '⚠ The AI provider says this key is out of quota right now (rate limit). Wait a minute and try again, or check your plan at aistudio.google.com/rate-limit.'
        : '⚠ ' + ((e && e.message) || e);
    } finally {
      q2('abAskBtn').disabled = false;
      boardCtrl = null;
    }
  }
  q2('abAskBtn').addEventListener('click', askBoard);
  q2('abAskInput').addEventListener('keydown', e => { if (e.key === 'Enter') askBoard(); });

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
    async openBoard(opts) {
      await loadCfg(); syncBoardKey();
      boardGetItems = opts.getItems; boardGetCards = opts.getCards || null; boardFocus = opts.focus || null;
      boardCtx = null; boardChat = []; qaChat = [];
      const selN = boardGetCards ? boardGetCards().filter(c => c.selected).length : 0;
      q2('abScope').value = 'all'; q2('abWeb').checked = cfg.webSearch !== false;
      q2('abScopeInfo').textContent = selN ? '(' + selN + ' selected — switch to use only those)' : '';
      q2('abSummary').textContent = ''; q2('abChips').innerHTML = ''; q2('abHighlights').innerHTML = ''; q2('abHighlights').style.display = 'none'; q2('abTopicsLbl').style.display = 'none'; q2('abTakeLbl').style.display = 'none';
      q2('abLog').innerHTML = ''; q2('abStatus').textContent = '';
      root2.classList.remove('ai-hide');
      q2(cfg.keys[cfg.provider] ? 'abSummarizeBtn' : 'abKey').focus();
    }
  };
})();
