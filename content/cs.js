// ── Shelf content script: selection bar, highlighter, floating widget ────────

const WIDGET_ID = '__shelf_floating__';
let widgetEl = null;
let shadow    = null;
let hidden    = false;   // widget switched off: neither pill nor panel is on screen
// x/y = the pill's top-left. fromRight/fromBottom are set instead when the pill sits in the right/bottom
// half, so it stays in its corner when the window size changes.
let ws = { x: null, y: 140, w: 300, h: 440, fromRight: null, fromBottom: null };

// ── Messaging ─────────────────────────────────────────────────────────────────
function msgSW(payload, cb) {
  if (!chrome.runtime || !chrome.runtime.id) {           // extension was reloaded; this page's script is orphaned
    try { shelfToast('Shelf was updated — refresh this page (⌘R)'); } catch(e) {}
    if (cb) cb(null); return;
  }
  try {
    chrome.runtime.sendMessage(payload, r => {
      if (chrome.runtime.lastError) { if (cb) cb(null); return; }
      if (cb) cb(r || null);
    });
  } catch(e) {
    try { shelfToast('Shelf was updated — refresh this page (⌘R)'); } catch(e2) {}
    if (cb) cb(null);
  }
}
function msgSWAsync(payload) {
  return new Promise(res => msgSW(payload, res));
}

// ── Marker styles ────────────────────────────────────────────────────────────
const HL_STYLES = [
  { id:'highlighter', name:'Highlighter', colors:['#FFE066','#FFB3C7'] },
  { id:'marker',      name:'Marker',      colors:['#FF9F43','#4FC3F7'] },
  { id:'pen',         name:'Pen',         colors:['#E24B4A','#185FA5'] },
  { id:'glitter',     name:'Glitter',     colors:['#FFD700','#FF7AD9'] },
];
function styleCss(style, c) {
  const base = 'color:inherit !important;cursor:pointer;padding:0;';
  if (style === 'marker')
    return base + 'background:linear-gradient(transparent 30%,'+c+' 30%,'+c+' 92%,transparent 92%) !important;border-radius:3px;box-decoration-break:clone;-webkit-box-decoration-break:clone;';
  if (style === 'pen')
    return 'cursor:pointer;padding:0;background:none !important;color:'+c+' !important;text-decoration:underline wavy '+c+' !important;text-decoration-thickness:1.5px !important;text-underline-offset:3px !important;font-weight:600;';
  if (style === 'glitter')
    return base + 'background-image:radial-gradient(circle,#fff 0 1px,transparent 1.6px),radial-gradient(circle,#fff 0 1px,transparent 1.6px),linear-gradient(90deg,'+c+'bb,#fff6b0cc 25%,'+c+'bb 50%,#fff6b0cc 75%,'+c+'bb) !important;background-size:8px 8px,13px 13px,200% 100% !important;border-radius:3px;animation:__shelf_glit 2.4s linear infinite;box-decoration-break:clone;-webkit-box-decoration-break:clone;';
  return base + 'background:'+c+' !important;border-radius:2px;';           // highlighter
}
// each swatch is a tiny preview of the real style: a letter on paper
function swatchHtml(st, c) {
  const css = st.id === 'marker'  ? 'background:linear-gradient(#fff 34%,'+c+' 34%,'+c+' 84%,#fff 84%)'
            : st.id === 'pen'     ? 'background:#fff;color:'+c+';text-decoration:underline wavy '+c+' 1.5px;text-underline-offset:2px'
            : st.id === 'glitter' ? 'background:radial-gradient(circle at 25% 28%,#fff 0 1.2px,transparent 1.8px),radial-gradient(circle at 76% 70%,#fff 0 1.2px,transparent 1.8px),linear-gradient(120deg,'+c+',#fff6b0,'+c+')'
            : 'background:'+c;
  return '<button class="sw" data-s="'+st.id+'" data-c="'+c+'" title="'+st.name+'" aria-label="'+st.name+' '+c+'" style="'+css+'">A</button>';
}
(function injectKeyframes() {
  if (document.getElementById('__shelf_kf__')) return;
  const st = document.createElement('style'); st.id = '__shelf_kf__';
  st.textContent = '@keyframes __shelf_glit{from{background-position:0 0,4px 5px,0 0}to{background-position:8px 8px,17px 18px,200% 0}}';
  (document.head || document.documentElement).appendChild(st);
})();

// ── Selection bar: pick a tool + colour → highlights the text and saves it ────
const SESSION_ID = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2,6);
let selBar = null;        // host element; its content lives in a shadow root so page CSS can't restyle it
let selBarRects = null;   // () => { first, last, box } of what the bar points at, in viewport coordinates
let lastRange = null;
let boardInfo = { boards:[], active:null };

document.addEventListener('mouseup', e => {
  if (widgetEl && e.target === widgetEl) return;          // dragging or clicking the Shelf widget
  if (selBar && selBar.contains(e.target)) return;
  if (e.target.closest && e.target.closest('mark.__shelf_hl__')) return;
  setTimeout(() => {
    if (selBar) return;                                   // never rebuild a bar that is already showing
    const sel = window.getSelection(), text = sel && sel.toString().trim();
    if (text && text.length > 2 && !sel.isCollapsed) { lastRange = sel.getRangeAt(0).cloneRange(); showSelBar(); }
  }, 150);
});
document.addEventListener('mousedown', e => {
  if (selBar && !selBar.contains(e.target)) removeSelBar();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') removeSelBar(); });

// The bar is position:fixed, so follow the text when the page (or any scroller inside it) moves
let barRaf = 0;
function followText() {
  if (!selBar || barRaf) return;
  barRaf = requestAnimationFrame(() => { barRaf = 0; placeBar(); });
}
window.addEventListener('scroll', followText, { capture:true, passive:true });
window.addEventListener('resize', followText);

function rectsOf(node) {          // node: Range or Element
  const rs = [...node.getClientRects()].filter(r => r.width > 0 && r.height > 0);
  if (!rs.length) return null;
  return { first:rs[0], last:rs[rs.length-1],
    top:Math.min(...rs.map(r => r.top)), bottom:Math.max(...rs.map(r => r.bottom)) };
}
const BAR_GAP = 12;
function placeBar() {
  if (!selBar) return;
  const r = selBarRects && selBarRects();
  const vw = viewW(), vh = window.innerHeight;
  if (!r || r.bottom < 0 || r.top > vh) { selBar.style.visibility = 'hidden'; return; }
  const w = selBar.offsetWidth, h = selBar.offsetHeight;
  // above the first selected line; if there is no room, below the last one; if neither fits, pinned to the top
  const above = r.top - BAR_GAP - h >= 6;
  const below = !above && r.bottom + BAR_GAP + h <= vh - 6;
  const line  = below ? r.last : r.first;
  const top   = above ? r.top - BAR_GAP - h : below ? r.bottom + BAR_GAP : 6;
  selBar.style.left = Math.max(6, Math.min(line.left + line.width/2 - w/2, vw - w - 6)) + 'px';
  selBar.style.top  = top + 'px';
  selBar.style.visibility = 'visible';
  const menu = selBar.shadowRoot.querySelector('.menu');
  if (menu) {                                             // open away from the text when there is room
    const up = above && top - 12 >= Math.min(menu.scrollHeight, 220);
    menu.style.top    = up ? 'auto' : 'calc(100% + 6px)';
    menu.style.bottom = up ? 'calc(100% + 6px)' : 'auto';
  }
}
function openBar(html, rects) {
  removeSelBar();
  if (!rects()) return null;                              // nothing visible to point at
  selBarRects = rects;
  selBar = document.createElement('div');
  selBar.className = '__shelf_bar__';
  selBar.style.cssText = 'all:initial;position:fixed;left:0;top:0;visibility:hidden;z-index:2147483647;';
  const root = selBar.attachShadow({ mode:'open' });
  root.innerHTML = '<style>'+BAR_CSS+'</style><div class="bar" role="toolbar" aria-label="Shelf">'+html+'</div>';
  selBar.addEventListener('mousedown', e => e.preventDefault());         // keep the text selected
  document.documentElement.appendChild(selBar);
  placeBar();
  return root;
}
function showSelBar() {
  const range = lastRange;
  const root = openBar(
    '<button class="btn chip" data-board title="Board these go to — click to change">📌 <span>…</span><i>▾</i></button>' +
    '<span class="sep"></span>' +
    HL_STYLES.map(st => '<span class="grp">'+st.colors.map(c => swatchHtml(st, c)).join('')+'</span>').join('') +
    '<span class="sep"></span><button class="btn clip" data-clip title="Save the selected text as a card">✦ Clip</button>',
    () => rectsOf(range));
  if (!root) return;
  root.querySelectorAll('.sw').forEach(d => d.addEventListener('click', () => {
    removeSelBar(); highlightRange(range, d.dataset.s, d.dataset.c);
  }));
  root.querySelector('[data-clip]').addEventListener('click', () => {
    const text = range.toString().trim();
    removeSelBar();
    msgSW({ type:'SAVE_ITEM', item:{ type:'text', text, title:text.slice(0,70)+(text.length>70?'…':''), sourceUrl:location.href, sourceTitle:document.title, source:'selection', tags:[] } },
      r => shelfToast(r && r.ok ? '✦ Clipped to Shelf' : 'Could not reach Shelf'));
  });
  root.querySelector('[data-board]').addEventListener('click', () => toggleBoardMenu());
  refreshBoardChip();
}
function removeSelBar() { if (selBar) { selBar.remove(); selBar = null; selBarRects = null; } }

const BAR_CSS = `
*{box-sizing:border-box}
.bar{display:flex;flex-wrap:nowrap;align-items:center;gap:6px;width:max-content;padding:5px 6px;
  background:#151515;border:1px solid #333;border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.28);
  font:500 12px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;animation:in .12s ease-out}
@keyframes in{from{opacity:0;transform:translateY(4px)}}
@media (prefers-reduced-motion:reduce){.bar{animation:none}}
.btn{font:inherit;height:26px;padding:0 9px;border:none;border-radius:8px;background:transparent;color:#eee;cursor:pointer;white-space:nowrap}
.btn:hover{background:#333}
.chip{background:#262626;color:#ddd}
.chip i{font-style:normal;font-size:9px;opacity:.6;margin-left:4px}
.clip{background:#fff;color:#111;font-weight:600}
.clip:hover{background:#e6e4de}
.sep{width:1px;height:18px;background:#3a3a3a}
.grp{display:flex;gap:3px}
.sw{width:24px;height:24px;padding:0;border:none;border-radius:7px;color:#111;cursor:pointer;
  font:700 13px/24px Georgia,serif;text-align:center;transition:transform .1s}
.sw:hover{transform:translateY(-2px)}
button:focus-visible{outline:2px solid #8ab4ff;outline-offset:1px}
.menu{position:absolute;left:0;min-width:160px;max-width:280px;max-height:220px;overflow-y:auto;padding:5px;
  background:#151515;border:1px solid #333;border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.28);
  font:500 12px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
.menu .btn{display:block;width:100%;text-align:left;overflow:hidden;text-overflow:ellipsis}
.menu .on{background:#fff;color:#111}
@media (max-width:460px){.bar{gap:4px;padding:4px}.grp{gap:2px}.sw{width:20px;height:22px;line-height:22px}.sep{display:none}.btn{padding:0 6px}.chip span{display:none}}
`;

function refreshBoardChip() {
  msgSW({ type:'GET_DATA' }, r => {
    if (!r || !r.ok) return;
    boardInfo = { boards:r.boards||[], active:r.activeBoardId };
    const b = boardInfo.boards.find(b=>b.id===boardInfo.active) || boardInfo.boards[0];
    const sp = selBar && selBar.shadowRoot.querySelector('[data-board] span');
    if (sp && b) sp.textContent = b.name.length > 16 ? b.name.slice(0,15)+'…' : b.name;
    placeBar();                                           // the name changes the bar's width
  });
}
function toggleBoardMenu() {
  if (!selBar) return;
  const root = selBar.shadowRoot, old = root.querySelector('.menu');
  if (old) { old.remove(); return; }
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.innerHTML = boardInfo.boards.map(b =>
    '<button class="btn'+(b.id===boardInfo.active?' on':'')+'" data-b="'+String(b.id).replace(/"/g,'')+'">📌 '+escH(b.name)+'</button>').join('');
  menu.querySelectorAll('[data-b]').forEach(btn => btn.addEventListener('click', () => {
    msgSW({ type:'SET_BOARD', id:btn.dataset.b }, () => { menu.remove(); refreshBoardChip(); });
  }));
  root.appendChild(menu);
  placeBar();
}

// ── Highlighter ──────────────────────────────────────────────────────────────
function pageUrl() { return location.href.split('#')[0]; }

function wrapRange(range, style, color, hid) {
  let nodes = [];
  const root = range.commonAncestorContainer;
  if (root.nodeType === 3) nodes = [root];
  else {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: n => range.intersectsNode(n) && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT });
    while (w.nextNode()) nodes.push(w.currentNode);
  }
  let count = 0;
  nodes.forEach(n => {
    if (n.parentElement && n.parentElement.closest('#__shelf_floating__,.__shelf_bar__')) return;
    let s = n === range.startContainer ? range.startOffset : 0;
    let e = n === range.endContainer ? range.endOffset : n.nodeValue.length;
    if (e <= s) return;
    let mid = s > 0 ? n.splitText(s) : n;
    if (e - s < mid.nodeValue.length) mid.splitText(e - s);
    const mark = document.createElement('mark');
    mark.className = '__shelf_hl__';
    mark.dataset.hid = hid;
    mark.style.cssText = styleCss(style, color);
    mid.parentNode.insertBefore(mark, mid);
    mark.appendChild(mid);
    count++;
  });
  return count;
}

function highlightRange(range, style, color) {
  if (!range) return;
  const text = range.toString().trim();
  if (!text) return;
  const hid = 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2,5);
  if (!wrapRange(range, style, color, hid)) return;
  window.getSelection().removeAllRanges();
  msgSW({ type:'HIGHLIGHT_ADD', hl:{ id:hid, text, style, color, ts:Date.now(), url:pageUrl(), title:document.title, sessionId:SESSION_ID } }, r => {
    if (r && r.ok) shelfToast('✓ Saved to “' + r.board + '”');
  });
}

function highlightSelection() {     // shortcut / right-click menu: default highlighter, current board
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.toString().trim()) { shelfToast('Select some text first, then highlight'); return; }
  highlightRange(sel.getRangeAt(0).cloneRange(), 'highlighter', HL_STYLES[0].colors[0]);
}

function unwrapHighlight(hid) {
  document.querySelectorAll('mark.__shelf_hl__[data-hid="'+hid+'"]').forEach(m => {
    const p = m.parentNode; while (m.firstChild) p.insertBefore(m.firstChild, m); p.removeChild(m); p.normalize();
  });
}

// click an existing highlight → small "Remove" chip
document.addEventListener('click', e => {
  const m = e.target.closest && e.target.closest('mark.__shelf_hl__');
  if (!m) return;
  const hid = m.dataset.hid;
  const root = openBar('<button class="btn">✕ Remove highlight</button>', () => m.isConnected ? rectsOf(m) : null);
  if (root) root.querySelector('button').addEventListener('click', () => {
    unwrapHighlight(hid); msgSW({ type:'HIGHLIGHT_DELETE', id:hid }); removeSelBar();
  });
}, true);

// re-apply saved highlights for this page (best effort: text inside a single node)
function restoreHighlights() {
  msgSW({ type:'HIGHLIGHT_GET', url:pageUrl() }, r => {
    if (!r || !r.ok) return;
    (r.hls || []).forEach(h => {
      if (document.querySelector('mark.__shelf_hl__[data-hid="'+h.id+'"]')) return;
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode: n => n.parentElement && !n.parentElement.closest('mark.__shelf_hl__,script,style,textarea,#__shelf_floating__') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT });
      while (w.nextNode()) {
        const n = w.currentNode, i = n.nodeValue.indexOf(h.text);
        if (i >= 0) { const rg = document.createRange(); rg.setStart(n, i); rg.setEnd(n, i + h.text.length); wrapRange(rg, h.style || 'highlighter', h.color, h.id); break; }
      }
    });
  });
}
setTimeout(restoreHighlights, 900);

function shelfToast(msg) {
  const d = document.createElement('div');
  d.textContent = msg;
  d.style.cssText = 'position:fixed;bottom:20px;right:20px;background:#111;color:#fff;font-family:-apple-system,sans-serif;font-size:13px;padding:10px 18px;border-radius:10px;z-index:2147483647;pointer-events:none;opacity:1;transition:opacity .3s';
  document.documentElement.appendChild(d);
  setTimeout(() => { d.style.opacity = '0'; setTimeout(() => d.remove(), 300); }, 2400);
}

// ── Keep the widget's Recent list + board name live ──────────────────────────
let recentTimer = null;
try {
  chrome.storage.onChanged.addListener(ch => {
    if (ch.widgetHidden) setHidden(!!ch.widgetHidden.newValue);          // switched on/off, from any tab
    if (!(ch.items || ch.activeBoardId || ch.boards)) return;
    clearTimeout(recentTimer);
    recentTimer = setTimeout(() => {
      const panel = shadow && shadow.getElementById('panel');
      if (panel) { loadRecent(panel); refreshBoardName(panel); }
    }, 250);
  });
} catch(e) {}

// Keys typed in the widget are stopped by content/guard.js before the page sees them,
// so the few keyboard shortcuts the widget itself needs are handled here.
window.__shelfKey = (e, path) => {
  if (e.type==='keydown' && e.key==='Enter' && path[0] && path[0].id==='bp-input') {
    shadow && shadow.getElementById('bp-create')?.click();
  }
};

// ── Messages from the background worker ──────────────────────────────────────
chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'SET_WIDGET') booted.then(() => { setHidden(!msg.on); if (msg.on) setOpen(true); });
  if (msg.type === 'RESTORE_WIDGET' && window.__shelfShowWidget) window.__shelfShowWidget();
  if (msg.type === 'HIGHLIGHT_SELECTION') highlightSelection();
});

// On/off switch for the whole widget. The worker stores it, so it holds in every tab and after a reload.
function setHidden(h) {
  if (h === hidden) return;
  hidden = h;
  setOpen(false);          // off: nothing on screen; on: the pill (the tab you are in then opens the panel)
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const EDGE = 6;                       // smallest gap to the window edge
let pillSize = { w:104, h:32 };       // measured whenever the pill is visible
function viewW() { return Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth); }   // without the scrollbar
function clamp(v, size, view) { return Math.max(EDGE, Math.min(view - size - EDGE, v)); }
function panelSize() { return { w:Math.min(ws.w, viewW() - 2*EDGE), h:Math.min(ws.h, window.innerHeight - 2*EDGE) }; }
function pillPos() {
  const vw = viewW(), vh = window.innerHeight;
  const x = ws.fromRight  != null ? vw - pillSize.w - ws.fromRight  : ws.x != null ? ws.x : vw;
  const y = ws.fromBottom != null ? vh - pillSize.h - ws.fromBottom : ws.y;
  return { x:clamp(x, pillSize.w, vw), y:clamp(y, pillSize.h, vh) };
}
// The panel opens at the pill, shifted just enough to be fully on screen
function panelPos() {
  const p = pillPos(), s = panelSize();
  return { x:clamp(p.x, s.w, viewW()), y:clamp(p.y, s.h, window.innerHeight) };
}
window.addEventListener('resize', () => { try { applyPos(); } catch(e) {} });
function setPos(x, y) {
  const vw = viewW(), vh = window.innerHeight;
  ws.x = x; ws.y = y;
  ws.fromRight  = x + pillSize.w/2 > vw/2 ? vw - pillSize.w - x : null;
  ws.fromBottom = y + pillSize.h/2 > vh/2 ? vh - pillSize.h - y : null;
  applyPos();
}
function applyPos() {
  if (!shadow) return;
  const pill  = shadow.getElementById('pill');
  const panel = shadow.getElementById('panel');
  if (!pill || !panel) return;
  if (pill.offsetWidth) pillSize = { w:pill.offsetWidth, h:pill.offsetHeight };
  const a = pillPos(), b = panelPos(), s = panelSize();
  pill.style.left   = a.x+'px'; pill.style.top   = a.y+'px';
  panel.style.left  = b.x+'px'; panel.style.top  = b.y+'px';
  panel.style.width = s.w+'px'; panel.style.height = s.h+'px';
}
// Pointer capture keeps the drag alive over iframes and past the window edge
function onDrag(el, { skip, start, move, end }) {
  let from = null, moved = false;
  el.addEventListener('mousedown', e => { if (!(skip && skip(e))) e.preventDefault(); });   // no text selection
  el.addEventListener('pointerdown', e => {
    if (e.button !== 0 || (skip && skip(e))) return;
    from = { x:e.clientX, y:e.clientY, at:start() }; moved = false;
    try { el.setPointerCapture(e.pointerId); } catch(err) {}
    e.stopPropagation();
  });
  el.addEventListener('pointermove', e => {
    if (!from) return;
    const dx = e.clientX - from.x, dy = e.clientY - from.y;
    if (!moved && Math.abs(dx) <= 4 && Math.abs(dy) <= 4) return;
    moved = true; move(from.at, dx, dy);
  });
  const stop = e => { if (!from) return; from = null; end(moved, e.type === 'pointercancel'); };
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointercancel', stop);
}
function ago(ts) {
  const m = Math.floor((Date.now()-ts)/60000);
  if (m<1) return 'just now'; if (m<60) return m+'m';
  const h = Math.floor(m/60); if (h<24) return h+'h'; return Math.floor(h/24)+'d';
}
function escH(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function autoTagLocal(text) {
  const s=(text||'').toLowerCase(), t=[];
  if(/hotel|resort|villa|booking/.test(s)) t.push('hotel');
  if(/beach|island|ocean|bay/.test(s))     t.push('beach');
  if(/food|restaurant|cafe/.test(s))       t.push('food');
  if(/flight|travel|trip/.test(s))         t.push('travel');
  if(/instagram|twitter|tiktok/.test(s))   t.push('social');
  if(/youtube|youtu\.be/.test(s))          t.push('video');
  if(/stock|invest|finance|crypto/.test(s))t.push('finance');
  if(/learn|course|tutorial/.test(s))      t.push('learning');
  if(/startup|business|saas/.test(s))      t.push('business');
  if(/github|code|api|tech/.test(s))       t.push('tech');
  return t;
}
function fileToB64(file) {
  return new Promise((res,rej)=>{ const r=new FileReader(); r.onload=()=>res(r.result); r.onerror=rej; r.readAsDataURL(file); });
}

// ── Build widget ──────────────────────────────────────────────────────────────
function buildWidget() {
  widgetEl = document.createElement('div');
  widgetEl.id = WIDGET_ID;
  // Host is invisible zero-size — pill and panel control their own fixed positions
  widgetEl.style.cssText = 'all:initial;position:static;display:block;width:0;height:0;';
  shadow = widgetEl.attachShadow({ mode:'open' });

  const style = document.createElement('style');
  style.textContent = CSS();
  shadow.appendChild(style);
  shadow.appendChild(buildPill());
  shadow.appendChild(buildPanel());

  document.documentElement.appendChild(widgetEl);
  applyPos();
}

// ── Pill ──────────────────────────────────────────────────────────────────────
function buildPill() {
  const pill = document.createElement('div');
  pill.id = 'pill';
  pill.innerHTML = '<span class="logo">shelf.</span><span class="hint">⌃⇧K</span>';

  onDrag(pill, {
    start: pillPos,
    move:  (p, dx, dy) => setPos(clamp(p.x+dx, pillSize.w, viewW()), clamp(p.y+dy, pillSize.h, window.innerHeight)),
    end:   (moved, cancelled) => { if (moved) saveState(); else if (!cancelled) setOpen(true); },   // a plain click opens the panel
  });

  return pill;
}

// ── Panel ─────────────────────────────────────────────────────────────────────
function buildPanel() {
  const panel = document.createElement('div');
  panel.id = 'panel';
  panel.style.cssText = `display:none;width:${ws.w}px;height:${ws.h}px;`;

  panel.innerHTML = `
    <div id="hdr">
      <span class="logo">shelf.</span>
      <button id="board-chip">📌 <span id="board-name">My Board</span></button>
      <button id="close-btn" title="Close">×</button>
    </div>
    <div id="board-picker" class="hidden">
      <div id="bp-list"></div>
      <div id="bp-new">
        <input id="bp-input" placeholder="New board name…" maxlength="40">
        <button id="bp-create">Create</button>
      </div>
    </div>
    <div id="body">
      <div id="compose">
        <div id="txt" contenteditable="true" role="textbox" aria-multiline="true" data-ph="type a note, paste a link or screenshot…"></div>
        <div id="imgrow"></div>
        <div id="compose-foot">
          <div id="chips"></div>
          <button id="savebtn">Save</button>
        </div>
      </div>
      <div id="actions">
        <button class="act" id="ss-btn">
          <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" viewBox="0 0 14 14"><rect x="1" y="2" width="12" height="10" rx="1.5"/><circle cx="7" cy="7" r="2.2"/></svg>
          Screenshot
        </button>
        <button class="act" id="region-btn">
          <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" viewBox="0 0 14 14"><path d="M2 5V2h3M9 2h3v3M12 9v3H9M5 12H2V9"/><rect x="4" y="4" width="6" height="6" rx="1"/></svg>
          Region crop
        </button>
        <button class="act" id="clip-btn">
          <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" viewBox="0 0 14 14"><path d="M3.5 2.5h7v3.5h-7z"/><path d="M2 6h10v6H2z"/></svg>
          Clip text
        </button>
        <button class="act act-full" id="board-btn">
          <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" viewBox="0 0 14 14"><rect x="1" y="1" width="5" height="5" rx=".8"/><rect x="8" y="1" width="5" height="5" rx=".8"/><rect x="1" y="8" width="5" height="5" rx=".8"/><rect x="8" y="8" width="5" height="5" rx=".8"/></svg>
          Open Whiteboard
        </button>
      </div>
      <div id="recent-lbl">Recent</div>
      <div id="recent"></div>
    </div>
    <div id="resizer"></div>
  `;

  wirePanel(panel);
  return panel;
}

function wirePanel(panel) {
  // ── Close ──
  panel.querySelector('#close-btn').addEventListener('click', () => setOpen(false));

  // ── Board chip toggle ──
  const boardPicker = panel.querySelector('#board-picker');
  panel.querySelector('#board-chip').addEventListener('click', e => {
    e.stopPropagation();
    boardPicker.classList.toggle('hidden');
    if (!boardPicker.classList.contains('hidden')) refreshBoardList(panel);
  });

  // ── Board picker: create ──
  panel.querySelector('#bp-create').addEventListener('click', async () => {
    const inp = panel.querySelector('#bp-input');
    const name = inp.value.trim();
    if (!name) return;
    const r = await msgSWAsync({ type:'CREATE_BOARD', name });
    if (!r || !r.ok) return;
    inp.value = '';
    await refreshBoardName(panel);
    await refreshBoardList(panel);
    loadRecent(panel);
  });

  panel.querySelector('#bp-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') panel.querySelector('#bp-create').click();
    if (e.key === 'Escape') boardPicker.classList.add('hidden');
  });

  // ── Header drag (exclude chip and close) ──
  onDrag(panel.querySelector('#hdr'), {
    skip:  e => e.target.closest('#board-chip') || e.target.closest('#close-btn'),
    start: panelPos,
    move:  (p, dx, dy) => { const s = panelSize(); setPos(clamp(p.x+dx, s.w, viewW()), clamp(p.y+dy, s.h, window.innerHeight)); },
    end:   moved => { if (moved) saveState(); },
  });

  // ── Resize (from the bottom-right corner, up to the window edge) ──
  onDrag(panel.querySelector('#resizer'), {
    start: () => ({ ...panelPos(), size:panelSize() }),
    move:  (p, dx, dy) => {
      ws.w = Math.max(240, Math.min(600, viewW() - p.x - EDGE, p.size.w+dx));
      ws.h = Math.max(320, Math.min(800, window.innerHeight - p.y - EDGE, p.size.h+dy));
      panel.style.width = ws.w+'px'; panel.style.height = ws.h+'px';
    },
    end:   moved => { if (moved) saveState(); },
  });

  // ── Compose: text chips ──
  const txt   = panel.querySelector('#txt');
  const chips = panel.querySelector('#chips');
  // text-box helpers: plain value + tiny whitelisted rich HTML (b / i / u)
  Object.defineProperty(txt,'value',{ get(){ return txt.innerText.replace(/\u00a0/g,' '); }, set(v){ txt.innerHTML=''; if(v) txt.textContent=v; } });
  const richHtml = () => {
    const walk = n => { let o=''; n.childNodes.forEach(c=>{
      if (c.nodeType===3) o+=c.nodeValue.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
      else if (c.nodeType===1) { const t={B:'b',STRONG:'b',I:'i',EM:'i',U:'u',BR:'br',DIV:'div',P:'div'}[c.tagName];
        if (t==='br') o+='<br>'; else if (t) o+='<'+t+'>'+walk(c)+'</'+t+'>'; else o+=walk(c); } });
      return o; };
    const h = walk(txt); return /<(b|i|u)>/.test(h) ? h : '';
  };
  txt.addEventListener('input', () => {
    if (!txt.innerText.trim()) txt.innerHTML='';

    chips.innerHTML = autoTagLocal(txt.value).map(t=>`<span class="chip">${t}</span>`).join('');
  });

  // ── Compose: paste image ──
  let pendingImgs = [];
  txt.addEventListener('paste', async e => {
    if (![...(e.clipboardData?.items||[])].some(i=>i.type.startsWith('image/'))) {
      e.preventDefault(); document.execCommand('insertText', false, e.clipboardData.getData('text/plain')); return;
    }
    for (const item of (e.clipboardData?.items||[])) {
      if (item.type.startsWith('image/')) {
        const data = await fileToB64(item.getAsFile());
        pendingImgs.push({ data, name:'pasted.png' });
        renderImgRow();
      }
    }
  });

  function renderImgRow() {
    const imgrow = panel.querySelector('#imgrow');
    imgrow.innerHTML = pendingImgs.map((img,i)=>
      `<div class="thumb" data-i="${i}"><img src="${img.data}" alt=""></div>`
    ).join('');
    imgrow.querySelectorAll('.thumb').forEach(el=>{
      el.addEventListener('click', ()=>{ pendingImgs.splice(parseInt(el.dataset.i),1); renderImgRow(); });
    });
  }

  // ── Save ──
  const savebtn = panel.querySelector('#savebtn');
  savebtn.addEventListener('click', async () => {
    const text = txt.value.trim();
    if (!text && !pendingImgs.length) return;
    savebtn.textContent='Saving…'; savebtn.disabled=true;
    const tags = autoTagLocal(text);
    if (pendingImgs.length) {
      for (const img of pendingImgs)
        await msgSWAsync({ type:'SAVE_ITEM', item:{ type:'image', imageData:img.data, title:text.slice(0,70)||'Image', note:text, source:'paste', tags } });
      pendingImgs=[]; renderImgRow();
    } else {
      const url = text.match(/https?:\/\/[^\s]+/)?.[0];
      if (url) await msgSWAsync({ type:'SAVE_ITEM', item:{ type:'link', url, title:text.slice(0,70), source:'widget', tags } });
      else      { const html = richHtml(); await msgSWAsync({ type:'SAVE_ITEM', item:{ type:'text', text, title:text.slice(0,70), source:'widget', tags, ...(html?{html}:{}) } }); }
    }
    txt.innerHTML=''; chips.innerHTML='';
    savebtn.disabled=false; savebtn.textContent='Saved ✓';
    setTimeout(()=>{ savebtn.textContent='Save'; }, 1400);
    loadRecent(panel);
  });

  // ── Quick actions ──
  // Hide the widget only while capturing (so it isn't in the shot), then bring it back as it was
  const hideWidget = () => { if (widgetEl) widgetEl.style.visibility='hidden'; };
  const showWidget = () => { if (widgetEl) widgetEl.style.visibility=''; };
  window.__shelfShowWidget = showWidget;
  panel.querySelector('#ss-btn').addEventListener('click', async ()=>{ hideWidget(); await new Promise(r=>setTimeout(r,300)); await msgSWAsync({type:'SCREENSHOT'}); showWidget(); loadRecent(panel); });
  panel.querySelector('#region-btn').addEventListener('click', async ()=>{
    hideWidget();
    const esc=e=>{ if(e.key==='Escape'){ showWidget(); document.removeEventListener('keydown',esc,true); } };
    document.addEventListener('keydown',esc,true);
    setTimeout(showWidget,90000);
    await new Promise(r=>setTimeout(r,150)); msgSWAsync({type:'REGION_SS'});
  });
  panel.querySelector('#clip-btn').addEventListener('click', async ()=>{ await msgSWAsync({type:'CLIP'}); loadRecent(panel); });
  panel.querySelector('#board-btn').addEventListener('click', async ()=>{
    await msgSWAsync({ type:'OPEN_BOARD' });
  });

  // ── Initial data load ──
  refreshBoardName(panel);
  loadRecent(panel);
}

// ── Board helpers ─────────────────────────────────────────────────────────────
let cachedBoards = [];
let cachedActiveId = null;

async function refreshBoardName(panel) {
  const r = await msgSWAsync({ type:'GET_DATA' });
  if (!r || !r.ok) return;
  cachedBoards   = r.boards || [];
  cachedActiveId = r.activeBoardId;
  const b = cachedBoards.find(b=>b.id===cachedActiveId) || cachedBoards[0];
  const nameEl = panel.querySelector('#board-name');
  if (nameEl && b) nameEl.textContent = b.name;
}

async function refreshBoardList(panel) {
  if (!cachedBoards.length) await refreshBoardName(panel);
  const list = panel.querySelector('#bp-list');
  if (!list) return;
  list.innerHTML = cachedBoards.map(b =>
    `<div class="bp-row${b.id===cachedActiveId?' bp-active':''}" data-id="${escH(b.id)}">${escH(b.name)}</div>`
  ).join('');
  list.querySelectorAll('.bp-row').forEach(el=>{
    el.addEventListener('click', async ()=>{
      await msgSWAsync({ type:'SET_BOARD', id:el.dataset.id });
      panel.querySelector('#board-picker').classList.add('hidden');
      await refreshBoardName(panel);
      loadRecent(panel);
    });
  });
}

async function loadRecent(panel) {
  const el = panel.querySelector('#recent');
  if (!el) return;
  const r = await msgSWAsync({ type:'GET_DATA' });
  if (!r||!r.ok) return;
  const items = (r.items||[]).filter(i=>i.type!=='frame'&&i.type!=='highlights'&&(!r.activeBoardId||i.boardId===r.activeBoardId)).slice(0,4);
  if (!items.length) { el.innerHTML='<div class="empty-msg">Nothing saved yet</div>'; return; }
  el.innerHTML = items.map(i=>`
    <div class="ri">
      <div class="ri-top">
        <span class="ri-type t-${escH(i.type)}">${escH(i.type)}</span>
        <span class="ri-time">${ago(i.createdAt)}</span>
      </div>
      <div class="ri-title">${escH(i.title||i.text?.slice(0,60)||'untitled')}</div>
    </div>`).join('');
}

// ── Open / close ──────────────────────────────────────────────────────────────
function setOpen(open) {
  if (!shadow) return;
  open = open && !hidden;
  const pill  = shadow.getElementById('pill');
  const panel = shadow.getElementById('panel');
  if (!pill||!panel) return;
  if (open) {
    pill.style.display  = 'none';
    panel.style.display = 'flex';
    // Close board picker when reopening
    const bp = panel.querySelector('#board-picker');
    if (bp) bp.classList.add('hidden');
    setTimeout(()=>{ const ta=panel.querySelector('#txt'); if(ta)ta.focus(); }, 60);
  } else {
    pill.style.display  = hidden ? 'none' : 'flex';
    panel.style.display = 'none';
  }
  applyPos();
}

// ── State ─────────────────────────────────────────────────────────────────────
async function loadState() {
  const r = await msgSWAsync({ type:'GET_WIDGET_STATE' });
  if (r&&r.ok&&r.state) {
    const s = r.state;
    ws = { x:s.x!==undefined?s.x:null, y:s.y||140, w:s.w||300, h:s.h||440, fromRight:s.fromRight??null, fromBottom:s.fromBottom??null };
    hidden = !!r.hidden;
  }
}
function saveState() {
  msgSWAsync({ type:'SET_WIDGET_STATE', state:{ ...ws } });
}

// ── CSS ───────────────────────────────────────────────────────────────────────
function CSS() { return `
@import url('https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@1&display=swap');
*,*::before,*::after { box-sizing:border-box; margin:0; padding:0; }

/* ── Pill ── */
#pill {
  position:fixed; display:flex; align-items:center; gap:7px;
  background:#111; color:#fff;
  padding:8px 15px 8px 13px; border-radius:999px;
  cursor:pointer; user-select:none; touch-action:none;
  box-shadow:0 3px 18px rgba(0,0,0,.35);
  z-index:2147483647;
  white-space:nowrap;
}
#pill .logo {
  font-family:'Instrument Serif',Georgia,serif;
  font-style:italic; font-size:15px; font-weight:400; line-height:1;
}
#pill .hint { font-size:10px; opacity:.65; font-family:monospace; letter-spacing:.06em; }

/* ── Panel ── */
#panel {
  position:fixed; flex-direction:column;
  background:#fff; border-radius:14px;
  border:1px solid #E5E3DC;
  box-shadow:0 6px 36px rgba(0,0,0,.18);
  z-index:2147483647; overflow:hidden;
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
  font-size:13px;
}

/* ── Header ── */
#hdr {
  display:flex; align-items:center; gap:7px;
  padding:10px 12px 10px; border-bottom:1px solid #f0f0ee;
  background:#fafaf8; cursor:grab; flex-shrink:0; user-select:none;
}
#hdr:active { cursor:grabbing; }
#hdr .logo {
  font-family:'Instrument Serif',Georgia,serif;
  font-style:italic; font-size:16px; font-weight:400; color:#111; letter-spacing:-.2px;
  flex-shrink:0;
}
#board-chip {
  flex:1; display:flex; align-items:center; gap:4px;
  padding:4px 10px; border-radius:99px;
  border:1px solid #e4e4e4; background:#f4f4f2;
  font-size:11px; color:#555; cursor:pointer; text-align:left;
  white-space:nowrap; overflow:hidden; max-width:160px;
  font-family:inherit;
}
#board-chip:hover { border-color:#bbb; background:#eeeeec; }
#board-name { overflow:hidden; text-overflow:ellipsis; max-width:110px; display:inline-block; }
#close-btn {
  background:none; border:none; font-size:19px; color:#bbb;
  cursor:pointer; line-height:1; padding:0 2px; flex-shrink:0;
  font-family:sans-serif; display:flex; align-items:center;
}
#close-btn:hover { color:#444; }

/* ── Inline board picker (hidden by default) ── */
#board-picker {
  background:#f8f8f6; border-bottom:1px solid #ebebeb;
  padding:6px 10px 8px; flex-shrink:0;
}
#board-picker.hidden { display:none; }
#bp-list { display:flex; flex-direction:column; gap:1px; margin-bottom:7px; }
.bp-row { padding:6px 9px; border-radius:7px; cursor:pointer; font-size:12px; color:#333; }
.bp-row:hover { background:#eee; }
.bp-active { color:#111; font-weight:600; background:#F3F2EE; }
#bp-new { display:flex; gap:5px; }
#bp-input {
  flex:1; padding:6px 9px; border:1px solid #e0e0e0; border-radius:8px;
  font-size:12px; outline:none; font-family:inherit; background:#fff;
}
#bp-input:focus { border-color:#aaa; }
#bp-create {
  background:#111; color:#fff; border:none;
  padding:6px 12px; border-radius:8px; font-size:11px;
  cursor:pointer; font-family:inherit; white-space:nowrap;
}
#bp-create:hover { background:#333; }

/* ── Body ── */
#body { flex:1; overflow-y:auto; padding:10px 11px 8px; display:flex; flex-direction:column; gap:9px; min-height:0; }
#body > * { flex-shrink:0; }

/* ── Compose ── */
#compose { background:#f9f9f7; border:1px solid #eaeaea; border-radius:10px; overflow:hidden; }
#txt {
  width:100%; background:transparent; border:none; outline:none;
  font-size:12.5px; color:#111; line-height:1.55; padding:9px 11px 6px;
  min-height:73px; max-height:160px; overflow-y:auto; font-family:inherit; display:block; box-sizing:border-box;
  white-space:pre-wrap; word-break:break-word; cursor:text;
}
#txt:focus, #txt:focus-visible { outline:none; box-shadow:none; }
#txt:empty::before { content:attr(data-ph); color:#bbb; font-style:italic; }
#imgrow { display:flex; gap:4px; padding:0 8px 6px; flex-wrap:wrap; }
#imgrow:empty { padding:0; }
.thumb { width:44px; height:33px; border-radius:5px; border:1px solid #eaeaea; overflow:hidden; cursor:pointer; background:#eee; flex-shrink:0; }
.thumb img { width:100%; height:100%; object-fit:cover; display:block; pointer-events:none; }
#compose-foot {
  display:flex; align-items:center; justify-content:space-between;
  padding:6px 10px; border-top:1px solid #f0f0f0;
}
#chips { display:flex; gap:3px; flex-wrap:wrap; flex:1; margin-right:6px; min-height:16px; }
.chip { font-size:9px; padding:2px 6px; border-radius:99px; background:#F3F2EE; border:1px solid #D3D1C7; color:#333; font-family:monospace; letter-spacing:.02em; }
#savebtn {
  background:#111; color:#fff; border:none; font-size:11px; font-weight:600;
  padding:6px 14px; border-radius:99px; cursor:pointer; white-space:nowrap; font-family:inherit;
}
#savebtn:hover { background:#333; }
#savebtn:disabled { background:#ccc; cursor:not-allowed; }

/* ── Actions ── */
#actions { display:grid; grid-template-columns:1fr 1fr; gap:5px; }
.act {
  display:flex; align-items:center; gap:5px; padding:8px 9px;
  border-radius:9px; border:1px solid #eaeaea; background:#fafaf8;
  cursor:pointer; font-size:11px; color:#444; font-family:inherit;
  width:100%; text-align:left; transition:background .1s,border-color .1s;
}
.act:hover { background:#f0f0ee; border-color:#ddd; }
.act:active { transform:scale(.97); }
.act-full { grid-column:1/-1; justify-content:center; }

/* ── Recent ── */
#recent-lbl { font-size:9px; letter-spacing:.1em; text-transform:uppercase; color:#bbb; font-family:monospace; }
#recent { display:flex; flex-direction:column; }
.empty-msg { font-size:12px; color:#bbb; font-style:italic; padding:2px 0; }
.ri { padding:7px 0; border-bottom:1px solid #f5f5f5; }
.ri:last-child { border:none; }
.ri-top { display:flex; justify-content:space-between; margin-bottom:2px; }
.ri-type { font-size:9px; text-transform:uppercase; letter-spacing:.05em; font-family:monospace; }
.t-screenshot { color:#534AB7; } .t-text { color:#888; } .t-image { color:#111; }
.t-link { color:#BA7517; } .t-sticky { color:#e6a817; } .t-highlight { color:#d4a900; }
.ri-time { font-size:9px; color:#ccc; font-family:monospace; }
.ri-title { font-size:12px; color:#555; overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; line-height:1.4; }

/* ── Resize handle ── */
button:focus-visible,input:focus-visible { outline:2px solid #111; outline-offset:1px; }
#resizer {
  position:absolute; bottom:0; right:0; width:18px; height:18px; cursor:se-resize;
  background:linear-gradient(135deg,transparent 40%,#d0d0d0 40%,#c0c0c0 50%,transparent 50%,transparent 65%,#d0d0d0 65%,#c0c0c0 75%,transparent 75%);
  border-radius:0 0 13px 0;
}
`; }

// ── Boot ──────────────────────────────────────────────────────────────────────
const booted = (async function boot() {
  document.querySelectorAll('#'+WIDGET_ID).forEach(el => el.remove());   // left behind by a copy from before an extension reload
  await loadState();
  buildWidget();
  setOpen(false);  // start as the pill, or not at all when switched off
})();
