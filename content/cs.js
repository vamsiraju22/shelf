// ── Shelf floating widget — v8.1 ─────────────────────────────────────────────

const WIDGET_ID = '__shelf_floating__';
let widgetEl = null;
let shadow    = null;
let isOpen    = false;
let ws = { x: null, y: 140, w: 300, h: 440 };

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
  { id:'highlighter', icon:'🖍', name:'Highlighter', colors:['#FFE066','#FFB3C7'] },
  { id:'marker',      icon:'🖊', name:'Marker',      colors:['#FF9F43','#4FC3F7'] },
  { id:'pen',         icon:'✒️', name:'Pen',         colors:['#E24B4A','#185FA5'] },
  { id:'glitter',     icon:'✨', name:'Glitter',     colors:['#FFD700','#FF7AD9'] },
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
function swatchBg(style, c) {
  return style === 'glitter' ? 'linear-gradient(135deg,'+c+',#fff6b0,'+c+')' : c;
}
(function injectKeyframes() {
  if (document.getElementById('__shelf_kf__')) return;
  const st = document.createElement('style'); st.id = '__shelf_kf__';
  st.textContent = '@keyframes __shelf_glit{from{background-position:0 0,4px 5px,0 0}to{background-position:8px 8px,17px 18px,200% 0}}';
  (document.head || document.documentElement).appendChild(st);
})();

// ── Selection bar: pick a tool + colour → highlights the text and saves it ────
const SESSION_ID = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2,6);
let selBar = null;
let lastRange = null;
let boardInfo = { boards:[], active:null };

document.addEventListener('mouseup', e => {
  if (selBar && selBar.contains(e.target)) return;
  if (e.target.closest && e.target.closest('mark.__shelf_hl__')) return;
  setTimeout(() => {
    if (selBar) return;                                   // never rebuild a bar that is already showing
    const sel = window.getSelection(), text = sel && sel.toString().trim();
    if (text && text.length > 2 && !sel.isCollapsed) { lastRange = sel.getRangeAt(0).cloneRange(); showSelBar(sel); }
  }, 150);
});
document.addEventListener('mousedown', e => {
  if (selBar && !selBar.contains(e.target)) removeSelBar();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') removeSelBar(); });

function showSelBar(sel) {
  removeSelBar();
  try {
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    selBar = document.createElement('div');
    selBar.className = '__shelf_bar__';
    selBar.style.left = Math.max(4, Math.min(rect.left + window.scrollX + rect.width/2 - 150, window.scrollX + window.innerWidth - 340)) + 'px';
    selBar.style.top  = Math.max(4, rect.top + window.scrollY - 50) + 'px';
    selBar.innerHTML =
      '<button class="__shelf_btn__ __shelf_chip__" data-board title="Board these go to — click to change">📌 <span>…</span></button>' +
      '<span class="__shelf_sep__"></span>' +
      HL_STYLES.map(st =>
        '<span class="__shelf_grp__" title="'+st.name+'"><span class="__shelf_ico__">'+st.icon+'</span>' +
        st.colors.map(c => '<button class="__shelf_dot__" data-s="'+st.id+'" data-c="'+c+'" title="'+st.name+'" style="background:'+swatchBg(st.id,c)+'"></button>').join('') +
        '</span>').join('') +
      '<span class="__shelf_sep__"></span><button class="__shelf_btn__" data-clip title="Save the selected text as a card">✦ Clip</button>';
    selBar.addEventListener('mousedown', e => e.preventDefault());       // keep the text selected
    selBar.querySelectorAll('.__shelf_dot__').forEach(d => d.addEventListener('click', () => {
      removeSelBar(); highlightRange(lastRange, d.dataset.s, d.dataset.c);
    }));
    selBar.querySelector('[data-clip]').addEventListener('click', () => {
      const text = (lastRange ? lastRange.toString() : '').trim();
      removeSelBar();
      msgSW({ type:'SAVE_ITEM', item:{ type:'text', text, title:text.slice(0,70)+(text.length>70?'…':''), sourceUrl:location.href, sourceTitle:document.title, source:'selection', tags:[] } },
        r => shelfToast(r && r.ok ? '✦ Clipped to Shelf' : 'Could not reach Shelf'));
    });
    selBar.querySelector('[data-board]').addEventListener('click', () => toggleBoardMenu());
    document.body.appendChild(selBar);
    refreshBoardChip();
  } catch(e) {}
}
function removeSelBar() { if (selBar) { selBar.remove(); selBar = null; } }

function refreshBoardChip() {
  msgSW({ type:'GET_DATA' }, r => {
    if (!r || !r.ok) return;
    boardInfo = { boards:r.boards||[], active:r.activeBoardId };
    const b = boardInfo.boards.find(b=>b.id===boardInfo.active) || boardInfo.boards[0];
    const sp = selBar && selBar.querySelector('[data-board] span');
    if (sp && b) sp.textContent = b.name.length > 16 ? b.name.slice(0,15)+'…' : b.name;
  });
}
function toggleBoardMenu() {
  if (!selBar) return;
  const old = selBar.querySelector('.__shelf_menu__');
  if (old) { old.remove(); return; }
  const menu = document.createElement('div');
  menu.className = '__shelf_menu__';
  menu.innerHTML = boardInfo.boards.map(b =>
    '<button class="__shelf_btn__'+(b.id===boardInfo.active?' __shelf_on__':'')+'" data-b="'+String(b.id).replace(/"/g,'')+'">📌 '+escH(b.name)+'</button>').join('');
  menu.querySelectorAll('[data-b]').forEach(btn => btn.addEventListener('click', () => {
    msgSW({ type:'SET_BOARD', id:btn.dataset.b }, () => { menu.remove(); refreshBoardChip(); });
  }));
  selBar.appendChild(menu);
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
  removeSelBar();
  const hid = m.dataset.hid, r = m.getBoundingClientRect();
  selBar = document.createElement('div');
  selBar.className = '__shelf_bar__';
  selBar.style.left = Math.max(4, r.left + window.scrollX) + 'px';
  selBar.style.top  = Math.max(4, r.top + window.scrollY - 40) + 'px';
  selBar.innerHTML = '<button class="__shelf_btn__">✕ Remove highlight</button>';
  selBar.querySelector('button').addEventListener('click', () => {
    unwrapHighlight(hid); msgSW({ type:'HIGHLIGHT_DELETE', id:hid }); removeSelBar();
  });
  document.body.appendChild(selBar);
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

// ── Toggle from background message ───────────────────────────────────────────
chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'TOGGLE_WIDGET') toggle();
  if (msg.type === 'RESTORE_WIDGET' && window.__shelfShowWidget) window.__shelfShowWidget();
  if (msg.type === 'HIGHLIGHT_SELECTION') highlightSelection();
});

function toggle() {
  if (!widgetEl) { buildWidget(); setOpen(true); }
  else setOpen(!isOpen);
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const PILL_W = 140;
function getX()       { return clampX(ws.x !== null ? ws.x : window.innerWidth - ws.w - 20, Math.min(ws.w, window.innerWidth - 16)); }
function clampX(x, w) { return Math.max(8, Math.min(window.innerWidth - w - 8, x)); }
function clampY(y)    { return Math.max(8, Math.min(window.innerHeight - 60, y)); }
// keep the panel fully on screen (close button + resize corner stay reachable) even if the window got smaller
window.addEventListener('resize', () => { try { applyPos(); fitPanel(); } catch(e) {} });
function fitPanel() {
  const panel = shadow && shadow.getElementById('panel'); if (!panel) return;
  panel.style.width  = Math.min(ws.w, window.innerWidth  - 16) + 'px';
  panel.style.height = Math.min(ws.h, window.innerHeight - clampY(ws.y) - 8) + 'px';
}
function setPos(x, y) { ws.x = x; ws.y = y; applyPos(); }
function applyPos() {
  if (!shadow) return;
  const pill  = shadow.getElementById('pill');
  const panel = shadow.getElementById('panel');
  const x = getX(), y = clampY(ws.y);
  if (pill)  { pill.style.left  = x+'px'; pill.style.top  = y+'px'; }
  if (panel) { panel.style.left = x+'px'; panel.style.top = y+'px'; fitPanel(); }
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

  let dragging = false;
  let moved    = false;   // true once mouse travels > 8px
  let ox=0, oy=0, sx=0, sy=0;

  pill.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    dragging = true; moved = false;
    ox = e.clientX; oy = e.clientY;
    sx = getX(); sy = ws.y;
    e.preventDefault();   // prevent text selection
    e.stopPropagation();
  });

  // Attach to window so mouse can leave pill while dragging
  window.addEventListener('mousemove', e => {
    if (!dragging) return;
    const dx = e.clientX - ox, dy = e.clientY - oy;
    if (!moved && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) moved = true;
    if (moved) setPos(clampX(sx + dx, PILL_W), clampY(sy + dy));
  });

  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    if (!moved) {
      // Pure click — open panel
      setOpen(true);
    } else {
      // Drag ended — just save position, do NOT open
      saveState();
    }
    moved = false;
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
  const hdr = panel.querySelector('#hdr');
  let hd=false, hox=0, hoy=0, hsx=0, hsy=0;
  hdr.addEventListener('mousedown', e => {
    if (e.target.closest('#board-chip') || e.target.closest('#close-btn')) return;
    hd=true; hox=e.clientX; hoy=e.clientY; hsx=getX(); hsy=ws.y;
    e.preventDefault();
  });
  window.addEventListener('mousemove', e => {
    if (!hd) return;
    setPos(clampX(hsx+(e.clientX-hox), ws.w), clampY(hsy+(e.clientY-hoy)));
  });
  window.addEventListener('mouseup', () => { if (!hd) return; hd=false; saveState(); });

  // ── Resize ──
  const resizer = panel.querySelector('#resizer');
  let rd=false, rox=0, roy=0, rw0=0, rh0=0;
  resizer.addEventListener('mousedown', e => {
    rd=true; rox=e.clientX; roy=e.clientY; rw0=ws.w; rh0=ws.h;
    e.preventDefault(); e.stopPropagation();
  });
  window.addEventListener('mousemove', e => {
    if (!rd) return;
    ws.w = Math.max(240, Math.min(600, rw0+(e.clientX-rox)));
    ws.h = Math.max(320, Math.min(800, rh0+(e.clientY-roy)));
    panel.style.width=ws.w+'px'; panel.style.height=ws.h+'px';
  });
  window.addEventListener('mouseup', () => { if (!rd) return; rd=false; saveState(); });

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
  isOpen = open;
  const pill  = shadow.getElementById('pill');
  const panel = shadow.getElementById('panel');
  if (!pill||!panel) return;
  if (open) {
    pill.style.display  = 'none';
    panel.style.display = 'flex';
    panel.style.width   = ws.w+'px';
    panel.style.height  = ws.h+'px';
    // Close board picker when reopening
    const bp = panel.querySelector('#board-picker');
    if (bp) bp.classList.add('hidden');
    setTimeout(()=>{ const ta=panel.querySelector('#txt'); if(ta)ta.focus(); }, 60);
  } else {
    pill.style.display  = 'flex';
    panel.style.display = 'none';
  }
  applyPos();
  saveState();
}

// ── State ─────────────────────────────────────────────────────────────────────
async function loadState() {
  const r = await msgSWAsync({ type:'GET_WIDGET_STATE' });
  if (r&&r.ok&&r.state) {
    const s = r.state;
    ws = { x:s.x!==undefined?s.x:null, y:s.y||140, w:s.w||300, h:s.h||440 };
  }
}
function saveState() {
  msgSWAsync({ type:'SET_WIDGET_STATE', state:{ x:ws.x, y:ws.y, w:ws.w, h:ws.h, open:false } });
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
  cursor:pointer; user-select:none;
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
(async function boot() {
  await loadState();
  buildWidget();
  setOpen(false);  // Always start as pill
})();
