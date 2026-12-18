// ── Messaging ─────────────────────────────────────────────────────────────────
function send(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(payload, (r) => {
        if (chrome.runtime.lastError) { resolve({ ok: false }); return; }
        resolve(r || { ok: false });
      });
    } catch (e) { resolve({ ok: false }); }
  });
}
function safeUrl(u){ u=String(u||'').trim(); return /^(https?:|mailto:)/i.test(u)?u:'#'; }
function slug(s){ return String(s||'board').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'')||'board'; }
function esc(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function domain(url) { try { return new URL(url).hostname.replace('www.',''); } catch { return url||''; } }
function ago(ts) {
  const m=Math.floor((Date.now()-ts)/60000);
  if(m<1)return 'just now'; if(m<60)return m+'m ago';
  const h=Math.floor(m/60); if(h<24)return h+'h ago';
  return Math.floor(h/24)+'d ago';
}

// ── State ─────────────────────────────────────────────────────────────────────
const world  = document.getElementById('world');
const canvas = document.getElementById('canvas');
const arrowSvg = document.getElementById('arrowLayer');

let cards    = {};   // id → { el, data }
let frames   = {};   // id → { el, data }
let arrows   = [];   // [{id,x1,y1,x2,y2,label}]
let selected = null;
let boards   = [];
let activeBoardId = null;
let vp       = { x:0, y:0, scale:1 };
let drag     = null;
let resize   = null;
let frameDrag= null;
let frameResize=null;
let isPan    = false;
let panPt    = null;
let spaceDown= false;
let maxZ     = 1;
let saveTimers = {};

// Arrow state
let arrowMode     = false;
let arrowDrawing  = null;  // { x1, y1 } while drawing
let arrowPreview  = null;  // preview SVG line
let tool='select';          // 'select' | 'hand'
let multi=new Set();        // ids of the selected cards / sections
let marquee=null, groupDrag=null, groupResize=null;
let selectedArrow = null;  // id of selected arrow

// ── Init ──────────────────────────────────────────────────────────────────────
async function init() {
  const r = await send({ type:'GET_DATA' });
  if (!r||!r.ok) { console.error('[Shelf] GET_DATA failed'); return; }
  activeBoardId = r.activeBoardId;
  boards = r.boards || [];
  updateBoardLabel();
  renderBmList();

  world.innerHTML = '';
  // Re-add SVG arrow layer after clearing
  world.appendChild(arrowSvg);
  cards = {}; frames = {}; arrows = []; maxZ = 1; multi = new Set(); clearMultiUI();

  const items = (r.items||[]).filter(i => !activeBoardId||i.boardId===activeBoardId||!i.boardId);
  items.forEach(item => {
    if (item.zIndex && item.zIndex > maxZ) maxZ = item.zIndex;
    if (item.type === 'frame') makeFrame(item);
    else makeCard(item);
  });

  // Restore arrows from storage
  const stored = await send({ type:'GET_ARROWS', boardId: activeBoardId });
  if (stored.ok && stored.arrows) { arrows = stored.arrows; renderAllArrows(); }

  document.getElementById('empty').classList.toggle('hide', items.length > 0 || arrows.length > 0);
  refreshBack();
  settleNew();
  // Tell the AI side panel which board is showing, so it loads that board's own chat.
  try { window.ShelfAI && window.ShelfAI.boardChanged({ id: activeBoardId, name: (boards.find(b=>b.id===activeBoardId)||{}).name || 'My Board' }); } catch(e) {}
  if (typeof clearSearch === 'function') clearSearch();  // drop any stale filter from the previous board
}

function updateBoardLabel() {
  try { const nm=(boards.find(b=>b.id===activeBoardId)||{}).name||'My Board'; document.title=nm+' — Shelf'; history.replaceState(null,'','#/'+slug(nm)); } catch(e) {}
  const b = boards.find(b=>b.id===activeBoardId)||boards[0];
  if (b) document.getElementById('boardLabel').textContent = b.name;
}

// ── Card factory ──────────────────────────────────────────────────────────────
// Tags are drawn by only some card layouts (text, link, template, image). For the rest
// (notes, highlights) add the same chip row so tags - AI or manual - show on every card.
function ensureTagRow(el, d) {
  const tags=(d.tags||[]).filter(Boolean);
  const old=el.querySelector(':scope > .card-body > .card-tags.tags-extra');
  if (old) old.remove();
  if (!tags.length || el.querySelector('.card-tags')) return;
  const body=el.querySelector(':scope > .card-body'); if (!body) return;
  const row=document.createElement('div');
  row.className='card-tags tags-extra';
  row.innerHTML=tags.map(t=>`<span class="ctag ${esc(t)}">${esc(t)}</span>`).join('');
  body.appendChild(row);
}

function makeCard(item, animate) {
  const el = document.createElement('div');
  el.className = 'card';
  el.dataset.id = item.id;
  el.style.left   = (item.x||80)+'px';
  el.style.top    = (item.y||80)+'px';
  el.style.width  = (item.w||280)+'px';
  el.style.zIndex = item.zIndex||1;
  if (item.bgColor) el.style.background = item.bgColor;

  el.innerHTML = buildInner(item);
  ensureTagRow(el, item);

  const rh = document.createElement('div');
  rh.className = 'rhandle';
  el.appendChild(rh);

  const acts = document.createElement('div');
  acts.className = 'cactions';
  acts.innerHTML =
    '<div class="cact del" title="Delete">✕</div>' +
    '<div class="cact dup" title="Duplicate">⧉</div>' +
    '<div class="cact arrow-start" title="Draw arrow from here">→</div>' +
    '<div class="cact ai-go" title="AI: summarise and tag (structured JSON)">✨</div>';
  el.appendChild(acts);

  el.addEventListener('mousedown', onCardDown);
  rh.addEventListener('mousedown', onResizeDown);
  el.addEventListener('dblclick', onCardDblClick);
  acts.querySelector('.del').addEventListener('click', e => { e.stopPropagation(); removeCard(item.id); });
  acts.querySelector('.dup').addEventListener('click', e => { e.stopPropagation(); dupCard(item.id); });
  acts.querySelector('.ai-go').addEventListener('click', e => { e.stopPropagation(); aiAnalyse(item.id); });
  acts.querySelector('.arrow-start').addEventListener('click', e => { e.stopPropagation(); startArrowFromCard(item.id); });

  if (animate) {
    el.style.opacity = '0'; el.style.transform = 'scale(.94)';
    requestAnimationFrame(() => {
      el.style.transition = 'opacity .15s, transform .15s';
      el.style.opacity = '1'; el.style.transform = 'scale(1)';
    });
  }

  world.appendChild(el);
  cards[item.id] = { el, data:item };
  return el;
}

// ── AI analysis (v9.0.0) ─────────────────────────────────────────────────────
// All the human-readable text of a card, for AI tagging and search. Pulls from
// every field a card type might use — a link/screenshot keeps its text in
// sourceTitle/url, not d.text — so these cards are taggable too, not just notes.
function cardPlainText(d){
  if (d.fields) return d.fields.filter(f=>f.v).map(f=>f.l+': '+f.v).join('\n');
  if (d.type==='highlights') {
    const q=(d.hls||[]).map(h=>h.text).filter(Boolean);
    return [d.sourceTitle||'', ...q].filter(Boolean).join('\n').trim();
  }
  const u=d.url||d.sourceUrl||'';
  return [
    d.title&&d.type!=='text'?d.title:'',
    d.sourceTitle&&d.sourceTitle!==d.title?d.sourceTitle:'',
    d.text||'',
    d.note||'',
    u?domain(u):''
  ].filter(Boolean).join('\n').trim();
}
function aiAnalyse(id){
  const c=cards[id]; if(!c) return;
  const text=cardPlainText(c.data);
  if (text.length<10) { alert('This card has too little text to analyse.'); return; }
  window.ShelfAI.open({ text, onApply: async (r)=>{
    const d=cards[id]?.data; if(!d) return;
    d.tags=Array.from(new Set([...(d.tags||[]), ...r.tags.map(t=>t.toLowerCase())])).slice(0,8);
    d.ai=r;
    await send({ type:'UPDATE_ITEM', id, patch:{ tags:d.tags, ai:r } });
    rebuildCard(id);
  }});
}

// ── Rich text (bold / italic / underline) ───────────────────────────────────
// Stored as a tiny whitelisted HTML subset in item.html; item.text stays plain.
function cleanRich(html){
  const doc=new DOMParser().parseFromString('<body>'+String(html||'')+'</body>','text/html');
  const MAP={B:'b',STRONG:'b',I:'i',EM:'i',U:'u',BR:'br',DIV:'div',P:'div'};
  const walk=n=>{
    let out='';
    n.childNodes.forEach(c=>{
      if (c.nodeType===3) out+=esc(c.nodeValue);
      else if (c.nodeType===1) {
        if (/^(SCRIPT|STYLE|IFRAME|OBJECT|EMBED)$/.test(c.tagName)) return;
        let t=MAP[c.tagName];
        if (!t) { const w=c.style&&c.tagName==='SPAN'?c.style:null;
          let inner=walk(c);
          if (w) { if (w.fontWeight==='bold'||parseInt(w.fontWeight)>=600) inner='<b>'+inner+'</b>'; if (w.fontStyle==='italic') inner='<i>'+inner+'</i>'; if ((w.textDecoration||'').includes('underline')) inner='<u>'+inner+'</u>'; }
          out+=inner; }
        else if (t==='br') out+='<br>';
        else out+='<'+t+'>'+walk(c)+'</'+t+'>';
      }
    });
    return out;
  };
  return walk(doc.body);
}
const hasFormat=h=>/<(b|i|u)>/.test(h||'');
const richBody=d=>d.html?cleanRich(d.html):esc(d.text||'');

function buildInner(d) {
  const tags = (d.tags||[]).filter(Boolean);
  const tagHtml = tags.length ? '<div class="card-tags">'+tags.map(t=>`<span class="ctag ${esc(t)}">${esc(t)}</span>`).join('')+'</div>' : '';
  const badgeCls = 'bg-'+(d.source||d.type||'saved');
  const badgeLabel = {screenshot:'screenshot',clip:'clipped',selection:'clipped',paste:'pasted','context-menu':'saved',page:'page',widget:'note',sticky:'note',text:'note',template:'template'}[d.source||d.type]||'saved';
  const fs=d.fontSize||13, ff=d.fontFamily||'inherit', fc=d.fontColor||'';
  const fw=d.bold?'600':'300', fi=d.italic?'italic':'normal';
  const style=esc(`font-size:${parseInt(fs)||13}px;font-family:${ff};${fc?'color:'+fc+';':''}font-weight:${fw};font-style:${fi}`);

  if (d.type==='sticky'||d.isSticky) {
    // A mix of vibrant + soft sticky colours; dots show on the selected note.
    const SC=['#FFF9E6','#FFE066','#FFB84D','#FF8C69','#FF6B9D','#C77DFF','#7B9CFF','#49D6C4','#A0E85B'];
    const cur=(d.bgColor||'#FFF9E6').toLowerCase();
    const dots=SC.map(c=>`<span class="sdot${c.toLowerCase()===cur?' on':''}" data-c="${c}" style="background:${c}" title="Recolour"></span>`).join('');
    return `<div class="card-body"><div class="sticky-ta sticky-ed" contenteditable="true" data-rich="1" data-ph="Type your note…" style="${style}" data-field="text">${richBody(d)}</div><div class="sticky-colors">${dots}</div></div>`;
  }

  if (d.type==='highlight') {
    const ICON={highlighter:'🖍',marker:'🖊',pen:'✒️',glitter:'✨'};
    const col=d.color||'#FFE066';
    const bar=d.style==='glitter'?`linear-gradient(180deg,${col},#fff3a8,${col})`:col;
    const ts=new Date(d.createdAt||Date.now()).toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
    const pen=d.style==='pen'&&!d.fontColor?`;color:${col}`:'';
    return `<div class="card-body"><div class="hl-top"><span>${ICON[d.style]||'🖍'}</span><a class="hl-src" href="${esc(safeUrl(d.sourceUrl||'#'))}" target="_blank" title="${esc(d.sourceTitle||'')}">${esc(domain(d.sourceUrl||''))} ↗</a><span class="hl-time">${ts}</span></div><div class="hl-wrap"><span class="hl-bar" style="background:${esc(bar)}"></span><div class="hl-quote" contenteditable="false" title="Double-click to edit" style="${style}${esc(pen)}" data-field="text">${esc(d.text||'')}</div></div></div>`;
  }

  if (d.type==='highlights') {
    const dm = domain(d.sourceUrl||'');
    const fmt = ts => new Date(ts).toLocaleString([], {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
    const ICON={highlighter:'🖍',marker:'🖊',pen:'✒️',glitter:'✨'};
    const bg=h=>h.style==='glitter'?`linear-gradient(180deg,${h.color},#fff3a8,${h.color})`:h.color;
    const rows = (d.hls||[]).map(h=>`<div class="hl-row" data-hid="${esc(h.id)}"><span class="hl-mark" style="background:${esc(bg(h))}"></span><div class="hl-body"><div class="hl-text"${h.style==='pen'?` style="color:${esc(h.color)};font-weight:600"`:''}>${esc(h.text)}</div><div class="hl-time">${ICON[h.style]||'🖍'} ${fmt(h.ts)}</div></div><span class="hl-x" title="Remove this highlight">✕</span></div>`).join('');
    return `<div class="card-body"><div class="hl-head"><span class="hl-ico">🖍</span><div style="flex:1;min-width:0"><div class="card-title">Highlights</div><a class="link-domain hl-src" href="${esc(safeUrl(d.sourceUrl||'#'))}" target="_blank" title="${esc(d.sourceTitle||'')}">${esc(dm)} ↗</a></div></div><div class="hl-meta">${esc(d.sourceTitle||'')}<br>${fmt(d.startedAt||d.createdAt||Date.now())} · ${(d.hls||[]).length} highlight${(d.hls||[]).length===1?'':'s'}</div>${rows}</div>`;
  }

  if (d.type==='template'&&d.fields) {
    const rows = d.fields.map(f=>`<div class="tpl-row"><span class="tpl-lbl">${esc(f.l)}</span><span class="tpl-val" contenteditable="true" data-field="field_${f.l}" data-ph="${esc(f.p)}">${esc(f.v||'')}</span></div>`).join('');
    return `<div class="card-body"><div style="display:flex;align-items:center;gap:6px;margin-bottom:8px"><span style="font-size:18px">${d.icon||'📋'}</span><span class="card-title">${esc(d.title||'')}</span></div>${tagHtml}${rows}</div>`;
  }

  if (d.type==='text') {
    // Simple, freely resizable text box — no badge, no tags (tags still power search).
    return `<div class="card-body"><div class="editable-text" contenteditable="true" data-rich="1" data-ph="Type something…" style="${style}" data-field="text">${richBody(d)}</div></div>`;
  }

  if (d.type==='link') {
    const dm=domain(d.url||d.sourceUrl||'');
    const icons={instagram:'📸',youtube:'▶️',booking:'🏨',airbnb:'🏠',tripadvisor:'🌍',google:'🗺️',maps:'🗺️',twitter:'🐦',linkedin:'💼',github:'⚙️'};
    const icon=Object.entries(icons).find(([k])=>dm.includes(k))?.[1]||'🔗';
    return `<div class="card-body"><span class="card-badge ${badgeCls}">${badgeLabel}</span>${tagHtml}<div class="link-row"><span class="link-icon">${icon}</span><div style="flex:1;min-width:0"><div class="card-title">${esc(d.title||d.sourceTitle||dm)}</div><div class="link-domain">${esc(dm)}</div></div></div><a class="link-href" href="${esc(safeUrl(d.url||d.sourceUrl||'#'))}" target="_blank">${esc(d.url||d.sourceUrl||'')}</a>${d.note?`<div class="card-note-lbl">${esc(d.note)}</div>`:''}</div>`;
  }

  const imgSrc=d.imageData||d.imageUrl||'';
  return `<div class="card-body">${imgSrc?`<img class="card-img" src="${esc(imgSrc)}" loading="lazy" draggable="false"><span class="card-badge ${badgeCls}">${badgeLabel}</span>`:`<span class="card-badge ${badgeCls}">${badgeLabel}</span>`}${tagHtml}${d.title?`<div class="card-title">${esc(d.title)}</div>`:''} ${d.note?`<div class="card-note-lbl">${esc(d.note)}</div>`:''}</div>`;
}

// ── Frame factory ─────────────────────────────────────────────────────────────
function makeFrame(item, animate) {
  const el = document.createElement('div');
  el.className = 'frame';
  el.dataset.id = item.id;
  el.style.left   = (item.x||60)+'px';
  el.style.top    = (item.y||60)+'px';
  el.style.width  = (item.w||320)+'px';
  el.style.height = (item.h||240)+'px';
  el.style.zIndex = 0;
  if (item.bgColor && item.bgColor !== 'transparent') {
    el.style.background = item.bgColor;
  }
  if (item.borderColor) el.style.borderColor = item.borderColor;

  const lbl = document.createElement('div');
  lbl.className = 'frame-label';
  lbl.contentEditable = 'true';
  lbl.textContent = item.title || 'Section';
  lbl.addEventListener('input', () => { item.title = lbl.textContent; persistFrame(item.id); });
  lbl.addEventListener('mousedown', e => e.stopPropagation());
  el.appendChild(lbl);

  const tidy = document.createElement('div');
  tidy.className = 'frame-tidy';
  tidy.textContent = '⇩ Tidy';
  tidy.title = 'Stack the cards in this section neatly';
  tidy.addEventListener('mousedown', e => e.stopPropagation());
  tidy.addEventListener('click', e => { e.stopPropagation(); arrangeFrame(item.id); });
  el.appendChild(tidy);

  const rh = document.createElement('div');
  rh.className = 'frame-resize';
  el.appendChild(rh);

  el.addEventListener('mousedown', onFrameDown);
  rh.addEventListener('mousedown', onFrameResizeDown);

  if (animate) {
    el.style.opacity = '0';
    requestAnimationFrame(() => { el.style.transition='opacity .15s'; el.style.opacity='1'; });
  }

  world.insertBefore(el, world.firstChild); // frames go behind cards
  frames[item.id] = { el, data:item };
  return el;
}

// ── Selection ─────────────────────────────────────────────────────────────────
function select(id) {
  if (multi.size) clearMultiUI();
  if (selected && selected!==id) {
    cards[selected]?.el.classList.remove('sel');
    frames[selected]?.el.classList.remove('sel');
  }
  selected = id;
  const isCard = !!cards[id];
  if (id && isCard) {
    cards[id].el.classList.add('sel');
    maxZ++; cards[id].el.style.zIndex=maxZ; cards[id].data.zIndex=maxZ;
  } else if (id && frames[id]) {
    frames[id].el.classList.add('sel');
  }
}

function deselect() {
  if (multi.size) clearMultiUI();
  if (selected) {
    cards[selected]?.el.classList.remove('sel');
    frames[selected]?.el.classList.remove('sel');
  }
  selected = null;
  // Also clear arrow selection
  if (selectedArrow) {
    selectedArrow = null;
    renderAllArrows();
    document.getElementById('__arrow_toolbar__')?.remove();
  }
}

// ── Card drag / resize ────────────────────────────────────────────────────────
function onCardDown(e) {
  if (e.button!==0) return;
  const tgt=e.target;
  if (tgt.tagName==='A'||tgt.tagName==='TEXTAREA'||tgt.isContentEditable||tgt.classList.contains('rhandle')||tgt.classList.contains('cact')||tgt.classList.contains('hl-x')) return;
  if (arrowMode) { endArrowOnCard(e.currentTarget.dataset.id); e.stopPropagation(); return; }
  const id=e.currentTarget.dataset.id;
  if (multiClick(e,id)) return;
  select(id);
  // Cancel any pan that started from canvas
  isPan=false; canvas.style.cursor=idleCursor();
  drag={id,ox:e.clientX,oy:e.clientY,sx:cards[id].data.x||0,sy:cards[id].data.y||0};
  e.preventDefault(); e.stopPropagation();
}

function onResizeDown(e) {
  e.stopPropagation(); e.preventDefault();
  const id=e.currentTarget.closest('.card').dataset.id;
  resize={id,ox:e.clientX,sw:cards[id].data.w||280};
}

// ── Frame drag / resize ───────────────────────────────────────────────────────
function cardsInFrame(f) {
  const fw=f.w||320, fh=f.h||240;
  return Object.values(cards).filter(c=>{
    const cx=(c.data.x||0)+(c.data.w||280)/2, cy=(c.data.y||0)+(c.el.offsetHeight||100)/2;
    return cx>=f.x&&cx<=f.x+fw&&cy>=f.y&&cy<=f.y+fh;
  });
}
function onFrameDown(e) {
  if (e.button!==0) return;
  if (e.target.classList.contains('frame-label')||e.target.classList.contains('frame-resize')) return;
  const id=e.currentTarget.dataset.id;
  if (multiClick(e,id)) return;
  select(id);
  isPan=false; canvas.style.cursor=idleCursor();
  const fd=frames[id].data;
  frameDrag={id,ox:e.clientX,oy:e.clientY,sx:fd.x||0,sy:fd.y||0,inside:cardsInFrame(fd).map(c=>({id:c.data.id,sx:c.data.x||0,sy:c.data.y||0}))};
  e.preventDefault(); e.stopPropagation();
}

function onFrameResizeDown(e) {
  e.stopPropagation(); e.preventDefault();
  const id=e.currentTarget.closest('.frame').dataset.id;
  frameResize={id,ox:e.clientX,oy:e.clientY,sw:frames[id].data.w||320,sh:frames[id].data.h||240};
}

// ── Safety net: never leave a drag / resize "stuck" to the cursor ───────────────
// If the button was released where the page couldn't see it (outside the window,
// over a menu, while the tab lost focus) end the gesture on the next move.
const gestureActive=()=>!!(drag||resize||frameDrag||frameResize||groupDrag||groupResize||marquee||isPan);
function endGestures(x,y){
  if (!gestureActive()) return;
  document.dispatchEvent(new MouseEvent('mouseup',{clientX:x,clientY:y,bubbles:true}));
}
document.addEventListener('mousemove',e=>{ if(e.buttons===0&&gestureActive()) endGestures(e.clientX,e.clientY); },true);
window.addEventListener('blur',()=>endGestures(-9999,-9999));
document.addEventListener('mouseleave',e=>{ if(e.buttons===0) endGestures(e.clientX,e.clientY); });
document.addEventListener('visibilitychange',()=>{ if(document.hidden) endGestures(-9999,-9999); });

// ── Mouse move / up ───────────────────────────────────────────────────────────
document.addEventListener('mousemove', (e) => {
  if (drag) {
    const dx=(e.clientX-drag.ox)/vp.scale, dy=(e.clientY-drag.oy)/vp.scale;
    const nx=drag.sx+dx, ny=drag.sy+dy;
    cards[drag.id].el.style.left=nx+'px'; cards[drag.id].el.style.top=ny+'px';
    cards[drag.id].data.x=nx; cards[drag.id].data.y=ny;
    updateArrowsForCard(drag.id);
    binFeedback(e, cards[drag.id].el);
  }
  if (resize) {
    const nw=Math.max(140,resize.sw+(e.clientX-resize.ox)/vp.scale);
    cards[resize.id].el.style.width=nw+'px'; cards[resize.id].data.w=nw;
  }
  if (frameDrag) {
    const dx=(e.clientX-frameDrag.ox)/vp.scale, dy=(e.clientY-frameDrag.oy)/vp.scale;
    const nx=frameDrag.sx+dx, ny=frameDrag.sy+dy;
    frames[frameDrag.id].el.style.left=nx+'px'; frames[frameDrag.id].el.style.top=ny+'px';
    frames[frameDrag.id].data.x=nx; frames[frameDrag.id].data.y=ny;
    frameDrag.inside.forEach(m=>{ const c=cards[m.id]; if(!c) return;
      c.data.x=m.sx+dx; c.data.y=m.sy+dy; c.el.style.left=c.data.x+'px'; c.el.style.top=c.data.y+'px'; updateArrowsForCard(m.id); });
    binFeedback(e, frames[frameDrag.id].el);
  }
  if (frameResize) {
    const nw=Math.max(120,frameResize.sw+(e.clientX-frameResize.ox)/vp.scale);
    const nh=Math.max(80,frameResize.sh+(e.clientY-frameResize.oy)/vp.scale);
    frames[frameResize.id].el.style.width=nw+'px'; frames[frameResize.id].el.style.height=nh+'px';
    frames[frameResize.id].data.w=nw; frames[frameResize.id].data.h=nh;
  }
  if (isPan&&panPt) {
    vp.x+=e.clientX-panPt.x; vp.y+=e.clientY-panPt.y;
    panPt={x:e.clientX,y:e.clientY}; applyVp();
  }
  if (arrowMode&&arrowDrawing&&arrowPreview) {
    const pt=screenToWorld(e.clientX,e.clientY);
    arrowPreview.setAttribute('x2',pt.x); arrowPreview.setAttribute('y2',pt.y);
  }
});

// ── Recycle bin ──────────────────────────────────────────────────────────────
const bin = document.getElementById('bin');
function overBin(x,y) {
  const r = bin.getBoundingClientRect();
  return x>=r.left-14 && x<=r.right+14 && y>=r.top-14 && y<=r.bottom+14;
}
function binFeedback(e, el) {
  bin.classList.add('hot');
  const o = overBin(e.clientX, e.clientY);
  bin.classList.toggle('over', o);
  el.classList.toggle('to-bin', o);
}
bin.addEventListener('click', () => {
  if (multi.size>1) removeMany([...multi]);
  else if (selectedArrow) deleteArrow(selectedArrow);
  else if (selected && cards[selected]) removeCard(selected);
  else if (selected && frames[selected]) removeFrame(selected);
});

document.addEventListener('mouseup', async (e) => {
  const binned = (drag||frameDrag) && overBin(e.clientX, e.clientY);
  bin.classList.remove('hot','over');
  document.querySelectorAll('.to-bin').forEach(n=>n.classList.remove('to-bin'));
  if (drag) {
    const d=drag; drag=null;
    if (binned) await removeCard(d.id, {x:d.sx,y:d.sy}); else await persist(d.id);
  }
  if (resize)       { const r=resize; resize=null; await persist(r.id); }
  if (frameDrag) {
    const d=frameDrag; frameDrag=null;
    if (binned) {
      d.inside.forEach(m=>{ const c=cards[m.id]; if(!c) return; c.data.x=m.sx; c.data.y=m.sy; c.el.style.left=m.sx+'px'; c.el.style.top=m.sy+'px'; });
      await removeFrame(d.id, {x:d.sx,y:d.sy});
    } else {
      await persistFrame(d.id);
      for (const m of d.inside) await persist(m.id);
    }
  }
  if (frameResize)  { const r=frameResize; frameResize=null; await persistFrame(r.id); }
  if (isPan) { isPan=false; canvas.style.cursor=idleCursor(); }
});

canvas.addEventListener('mousedown', (e) => {
  const onEmpty = e.target===canvas || e.target===world || e.target===arrowSvg;

  // Arrow mode: only act on empty canvas
  if (arrowMode && onEmpty) {
    deselect();
    if (arrowDrawing) { finishArrow(null, null); return; }
    const pt = screenToWorld(e.clientX, e.clientY);
    startArrowDraw(pt.x, pt.y);
    return;
  }

  // Pan: start on empty canvas with left or middle button
  // We also set a pending pan on any click and cancel it if a card drag starts
  if (!arrowMode && onEmpty && e.button===0 && tool==='select' && !spaceDown) { startMarquee(e); e.preventDefault(); return; }
  if (!arrowMode && onEmpty && (e.button===0 || e.button===1)) {
    deselect();
    isPan = true;
    panPt = { x: e.clientX, y: e.clientY };
    canvas.style.cursor = 'grabbing';
    e.preventDefault();
  }
});

// complete arrow on canvas click when drawing (not pan)
canvas.addEventListener('mouseup', (e) => {
  if (arrowMode && arrowDrawing && !isPan) {
    const pt=screenToWorld(e.clientX,e.clientY);
    finishArrow(pt.x,pt.y);
  }
});

// ── Keyboard ─────────────────────────────────────────────────────────────────
// True when focus is in a field where the key should type/edit, not trigger a shortcut.
function isTyping(t){ return !!t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable); }
document.addEventListener('keydown', (e) => {
  if (e.key===' '&&!isTyping(e.target)) {
    spaceDown=true; e.preventDefault();
  }
  if ((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='z'&&undoStack.length&&!isTyping(e.target)) {
    e.preventDefault(); runUndo(); return;
  }
  if (e.key==='Escape') {
    if (arrowMode) { toggleArrowMode(false); return; }
    deselect();
  }
  if ((e.key==='Delete'||e.key==='Backspace')&&!isTyping(e.target)) {
    e.preventDefault();
    if (multi.size>1) {
      removeMany([...multi]);
    } else if (selectedArrow) {
      deleteArrow(selectedArrow);
    } else if (selected) {
      if (cards[selected]) removeCard(selected);
      else if (frames[selected]) removeFrame(selected);
    }
  }
});
document.addEventListener('keyup', e => { if(e.key===' '){spaceDown=false;} });

// ── Double-click to edit ──────────────────────────────────────────────────────
function onCardDblClick(e) {
  e.stopPropagation();
  const id=e.currentTarget.dataset.id;
  const ta=e.currentTarget.querySelector('textarea');
  const ce=e.currentTarget.querySelector('[contenteditable]');
  if (ta) { ta.focus(); ta.select(); }
  if (ce) { if (ce.classList.contains('hl-quote')) ce.contentEditable='true'; ce.focus(); const r=document.createRange();r.selectNodeContents(ce);r.collapse(false);const s=window.getSelection();s.removeAllRanges();s.addRange(r); }
}

function readEditable(id,el){
  const d=cards[id].data;
  if (el.dataset.rich) {
    d.text=el.innerText.replace(/\n$/,'');
    const h=cleanRich(el.innerHTML);
    if (hasFormat(h)) d.html=h; else delete d.html;
  } else d.text=el.textContent;
}
// ── Auto-save text ─────────────────────────────────────────────────────────────
world.addEventListener('input', (e) => {
  const card=e.target.closest('.card'); if(!card) return;
  const id=card.dataset.id; if(!cards[id]) return;
  if (e.target.tagName==='TEXTAREA') cards[id].data.text=e.target.value;
  else if (e.target.isContentEditable) {
    const field=e.target.dataset.field;
    if (field&&field.startsWith('field_')) {
      const lbl=field.replace('field_','');
      const f=(cards[id].data.fields||[]).find(f=>f.l===lbl);
      if (f) f.v=e.target.textContent;
    } else {
      readEditable(id,e.target);
    }
  }
  clearTimeout(saveTimers[id]);
  saveTimers[id]=setTimeout(()=>persist(id),700);
});

world.addEventListener('focusout', async (e) => {
  const card=e.target.closest('.card'); if(!card) return;
  const id=card.dataset.id; if(!cards[id]) return;
  if (e.target.tagName==='TEXTAREA') cards[id].data.text=e.target.value;
  else if (e.target.isContentEditable) {
    const field=e.target.dataset.field;
    if (field&&field.startsWith('field_')) {
      const lbl=field.replace('field_','');
      const f=(cards[id].data.fields||[]).find(f=>f.l===lbl);
      if (f) f.v=e.target.textContent;
    } else {
      readEditable(id,e.target);
    }
  }
  clearTimeout(saveTimers[id]);
  if (e.target.classList && e.target.classList.contains('hl-quote')) e.target.contentEditable='false';
  await persist(id);
});

// ── Persist ───────────────────────────────────────────────────────────────────
async function persist(id) {
  if (!cards[id]) return;
  const d=cards[id].data;
  await send({ type:'UPDATE_ITEM', id, patch:{ x:d.x,y:d.y,w:d.w,zIndex:d.zIndex,text:d.text,html:d.html||null,fields:d.fields,note:d.note,hls:d.hls,bgColor:d.bgColor,fontSize:d.fontSize,fontFamily:d.fontFamily,fontColor:d.fontColor,bold:d.bold,italic:d.italic }});
}

async function persistFrame(id) {
  if (!frames[id]) return;
  const d=frames[id].data;
  await send({ type:'UPDATE_ITEM', id, patch:{ x:d.x,y:d.y,w:d.w,h:d.h,title:d.title,bgColor:d.bgColor,borderColor:d.borderColor }});
}

async function persistArrows() {
  await send({ type:'SAVE_ARROWS', boardId:activeBoardId, arrows });
}

// ── Undo toast ────────────────────────────────────────────────────────────────
let undoFn=null, undoTimer=null;
const undoStack=[];            // every undoable action, newest last (toolbar Undo + ⌘Z use this)
function syncUndoBtn(){
  const b=document.getElementById('tbUndo'); if(!b) return;
  const top=undoStack[undoStack.length-1];
  b.disabled=!top;
  b.title=top?('Undo: '+top.msg+'  (⌘Z)'):'Nothing to undo';
}
function notify(msg){ showUndo(msg,null); }
function showUndo(msg, fn, ms) {
  const t=document.getElementById('undoToast');
  document.getElementById('undoBtn').style.display=fn?'':'none';
  t.querySelector('span').textContent=msg;
  undoFn=fn; t.classList.add('on');
  if (fn) { undoStack.push({msg,fn}); if (undoStack.length>30) undoStack.shift(); }
  syncUndoBtn();
  clearTimeout(undoTimer);
  undoTimer=setTimeout(()=>{ t.classList.remove('on'); undoFn=null; },ms||7000);
}
async function runUndo() {
  const top=undoStack.pop();
  undoFn=null;
  document.getElementById('undoToast').classList.remove('on');
  clearTimeout(undoTimer);
  syncUndoBtn();
  if (top) { await top.fn(); notify('Undone: '+top.msg); }
}
document.getElementById('undoBtn').addEventListener('click', runUndo);
document.getElementById('tbUndo').addEventListener('click', runUndo);

// ── Delete / duplicate ────────────────────────────────────────────────────────
// Arrows attached to a deleted card go with it (and come back on undo).
function detachArrows(cardId) {
  const gone = arrows.filter(a=>a.fromCard===cardId||a.toCard===cardId);
  if (gone.length) { arrows = arrows.filter(a=>!gone.includes(a)); renderAllArrows(); persistArrows(); }
  return gone;
}

async function removeCard(id, pos) {
  if(!cards[id]) return;
  const snap={...cards[id].data};
  if (pos) { snap.x=pos.x; snap.y=pos.y; }
  const el=cards[id].el;
  const goneArrows=detachArrows(id);
  el.style.transition='opacity .15s, transform .15s';
  el.style.opacity='0'; el.style.transform='scale(.92)';
  deselect();
  setTimeout(()=>{ el.remove(); delete cards[id]; checkEmpty(); },150);
  await send({ type:'DELETE_ITEM', id });
  showUndo('Card deleted', async()=>{
    await send({ type:'SAVE_ITEM', item:snap });
    if (goneArrows.length) { arrows.push(...goneArrows); await persistArrows(); }
    await init();
  });
}

async function removeFrame(id, pos) {
  if(!frames[id]) return;
  const snap={...frames[id].data};
  if (pos) { snap.x=pos.x; snap.y=pos.y; }
  frames[id].el.remove(); delete frames[id]; deselect(); checkEmpty();
  await send({ type:'DELETE_ITEM', id });
  showUndo('Section deleted', async()=>{ await send({ type:'SAVE_ITEM', item:snap }); await init(); });
}

function checkEmpty() {
  const hasCards=Object.keys(cards).length>0||Object.keys(frames).length>0||arrows.length>0;
  document.getElementById('empty').classList.toggle('hide',hasCards);
}

async function dupCard(id) {
  if(!cards[id]) return;
  const d={...cards[id].data,x:(cards[id].data.x||0)+30,y:(cards[id].data.y||0)+30};
  delete d.id; delete d.zIndex;
  const r=await send({ type:'SAVE_ITEM',item:d });
  if(r.ok&&r.item) makeCard(r.item,true);
}

// ── Add note / text ───────────────────────────────────────────────────────────
function centerPt(off) {
  off=off||0;
  return { x:(-vp.x/vp.scale)+(canvas.clientWidth/vp.scale/2)-110+off, y:(-vp.y/vp.scale)+(canvas.clientHeight/vp.scale/2)-60+off };
}

async function addNote() {
  const pt=centerPt(Math.random()*60-30);
  const r=await send({ type:'SAVE_ITEM',item:{ type:'sticky',isSticky:true,text:'',title:'Note',source:'sticky',tags:[],boardId:activeBoardId,x:pt.x,y:pt.y,w:220,bgColor:'#FFF9E6',zIndex:++maxZ }});
  if(r.ok&&r.item){ makeCard(r.item,true); document.getElementById('empty').classList.add('hide'); setTimeout(()=>{ select(r.item.id); cards[r.item.id]?.el.querySelector('[contenteditable]')?.focus(); },80); }
}

async function addTextBlock() {
  const pt=centerPt(Math.random()*60-30);
  const r=await send({ type:'SAVE_ITEM',item:{ type:'text',text:'Double-click to edit',title:'',source:'text',tags:[],boardId:activeBoardId,x:pt.x,y:pt.y,w:240,zIndex:++maxZ }});
  if(r.ok&&r.item){ makeCard(r.item,true); document.getElementById('empty').classList.add('hide'); setTimeout(()=>{ select(r.item.id); const ce=cards[r.item.id]?.el.querySelector('[contenteditable]'); if(ce){ce.focus();document.execCommand('selectAll');} },80); }
}

async function addFrame() {
  const pt=centerPt(Math.random()*40-20);
  const id='f'+Date.now();
  const item={ id, type:'frame',title:'Section',x:pt.x-60,y:pt.y-80,w:340,h:260,boardId:activeBoardId,zIndex:0 };
  const r=await send({ type:'SAVE_ITEM',item });
  if(r.ok&&r.item){ makeFrame(r.item,true); document.getElementById('empty').classList.add('hide'); }
}

document.getElementById('addNoteBtn').addEventListener('click',addNote);
document.getElementById('addTextBtn').addEventListener('click',addTextBlock);
document.getElementById('addFrameBtn').addEventListener('click',addFrame);
document.getElementById('fab').addEventListener('click',addNote);

// ── Arrow mode ────────────────────────────────────────────────────────────────
function toggleArrowMode(force) {
  arrowMode = (force!==undefined) ? force : !arrowMode;
  document.getElementById('arrowBtn').classList.toggle('active',arrowMode);
  canvas.style.cursor = idleCursor();
  if (!arrowMode && arrowPreview) { arrowPreview.remove(); arrowPreview=null; arrowDrawing=null; }
}

document.getElementById('arrowBtn').addEventListener('click',()=>toggleArrowMode());

function startArrowFromCard(cardId) {
  const c=cards[cardId]; if(!c) return;
  const cx=(c.data.x||0)+(c.data.w||280)/2;
  const cy=(c.data.y||0)+(c.el.offsetHeight||120)/2;
  toggleArrowMode(true);
  startArrowDraw(cx,cy,cardId);
}

function startArrowDraw(x,y,fromCardId) {
  arrowDrawing={x1:x,y1:y,fromCard:fromCardId||null};
  arrowPreview=document.createElementNS('http://www.w3.org/2000/svg','line');
  arrowPreview.setAttribute('x1',x); arrowPreview.setAttribute('y1',y);
  arrowPreview.setAttribute('x2',x); arrowPreview.setAttribute('y2',y);
  arrowPreview.setAttribute('stroke','#111');
  arrowPreview.setAttribute('stroke-width','2');
  arrowPreview.setAttribute('stroke-dasharray','5,4');
  arrowPreview.setAttribute('marker-end','url(#arrowhead-green)');
  arrowSvg.appendChild(arrowPreview);
}

function endArrowOnCard(cardId) {
  if(!arrowDrawing) return;
  const c=cards[cardId]; if(!c) return;
  const cx=(c.data.x||0)+(c.data.w||280)/2;
  const cy=(c.data.y||0)+(c.el.offsetHeight||120)/2;
  finishArrow(cx,cy,cardId);
}

function finishArrow(x2,y2,toCardId) {
  if(!arrowDrawing) return;
  if(arrowPreview){arrowPreview.remove();arrowPreview=null;}
  if(x2!==null&&y2!==null){
    const arrow={ id:'a'+Date.now(), x1:arrowDrawing.x1,y1:arrowDrawing.y1,x2,y2,label:'',fromCard:arrowDrawing.fromCard||null,toCard:toCardId||null };
    arrows.push(arrow);
    renderArrow(arrow);
    persistArrows();
  }
  arrowDrawing=null;
  toggleArrowMode(false);
}

function renderArrow(a) {
  const g = document.createElementNS('http://www.w3.org/2000/svg','g');
  g.dataset.aid = a.id;
  const color  = a.color || '#888';
  const dashed = a.style === 'dashed';
  const isSel  = selectedArrow === a.id;
  const d      = calcArrowPath(a.x1,a.y1,a.x2,a.y2);
  const markerId = isSel ? 'arrowhead-sel' : ('arrowhead-' + color.replace('#',''));

  // Ensure marker exists for this color
  ensureMarker(color);

  // Wide transparent hit area (easier clicking)
  const hit = document.createElementNS('http://www.w3.org/2000/svg','path');
  hit.setAttribute('d', d);
  hit.setAttribute('stroke','transparent');
  hit.setAttribute('stroke-width','18');
  hit.setAttribute('fill','none');
  hit.style.cursor = 'pointer';
  hit.style.pointerEvents = 'stroke';
  g.appendChild(hit);

  // Visible path
  const path = document.createElementNS('http://www.w3.org/2000/svg','path');
  path.setAttribute('d', d);
  path.setAttribute('stroke', isSel ? '#111' : color);
  path.setAttribute('stroke-width', isSel ? '2.5' : '2');
  path.setAttribute('fill','none');
  path.setAttribute('stroke-linecap','round');
  path.style.pointerEvents = 'stroke';
  path.style.cursor = 'pointer';
  if (dashed) path.setAttribute('stroke-dasharray','8,5');
  path.setAttribute('marker-end', 'url(#' + (isSel ? 'arrowhead-sel' : 'arrowhead-c' + color.replace('#','')) + ')');
  g.appendChild(path);

  // Label
  if (a.label) {
    const mx=(a.x1+a.x2)/2, my=(a.y1+a.y2)/2;
    const bg = document.createElementNS('http://www.w3.org/2000/svg','rect');
    const lbl= document.createElementNS('http://www.w3.org/2000/svg','text');
    lbl.setAttribute('class','arrow-label');
    lbl.setAttribute('x', mx); lbl.setAttribute('y', my-6);
    lbl.setAttribute('fill', isSel ? '#111' : color);
    lbl.textContent = a.label;
    g.appendChild(lbl);
  }

  // Click to select
  [hit, path].forEach(el => {
    el.addEventListener('click', e => {
      e.stopPropagation();
      selectArrow(a.id);
    });
    el.addEventListener('dblclick', e => {
      e.stopPropagation();
      selectArrow(a.id);
      editArrowLabel(a, g);
    });
  });

  // Right-click to delete
  g.addEventListener('contextmenu', e => {
    e.preventDefault(); e.stopPropagation();
    deleteArrow(a.id);
  });

  arrowSvg.appendChild(g);

  // If selected, show inline toolbar
  if (isSel) renderArrowToolbar(a, g);
}

function ensureMarker(color) {
  // Always ensure both: the color marker AND the selection (green) marker
  const defs = arrowSvg.querySelector('defs');
  const colorId = 'arrowhead-c' + color.replace('#','');
  const selId   = 'arrowhead-sel';
  // Use document.getElementById — defs is SVGElement, has no getElementById method
  if (!document.getElementById(colorId)) {
    const m = document.createElementNS('http://www.w3.org/2000/svg','marker');
    m.setAttribute('id',colorId);
    m.setAttribute('markerWidth','8'); m.setAttribute('markerHeight','6');
    m.setAttribute('refX','7'); m.setAttribute('refY','3'); m.setAttribute('orient','auto');
    const p = document.createElementNS('http://www.w3.org/2000/svg','polygon');
    p.setAttribute('points','0 0,8 3,0 6'); p.setAttribute('fill',color);
    m.appendChild(p); defs.appendChild(m);
  }
  if (!document.getElementById(selId)) {
    const m = document.createElementNS('http://www.w3.org/2000/svg','marker');
    m.setAttribute('id',selId);
    m.setAttribute('markerWidth','8'); m.setAttribute('markerHeight','6');
    m.setAttribute('refX','7'); m.setAttribute('refY','3'); m.setAttribute('orient','auto');
    const p = document.createElementNS('http://www.w3.org/2000/svg','polygon');
    p.setAttribute('points','0 0,8 3,0 6'); p.setAttribute('fill','#111');
    m.appendChild(p); defs.appendChild(m);
  }
}

function selectArrow(id) {
  if (selectedArrow === id) return;
  deselect(); // deselect cards/frames
  selectedArrow = id;
  renderAllArrows(); // re-render so selected one shows highlighted + toolbar
}

function deselectArrow() {
  if (!selectedArrow) return;
  selectedArrow = null;
  renderAllArrows();
  // remove any floating toolbar
  document.getElementById('__arrow_toolbar__')?.remove();
}

function deleteArrow(id) {
  const gone = arrows.find(a => a.id === id);
  arrowSvg.querySelector(`g[data-aid="${id}"]`)?.remove();
  arrows = arrows.filter(a => a.id !== id);
  if (selectedArrow === id) selectedArrow = null;
  document.getElementById('__arrow_toolbar__')?.remove();
  persistArrows();
  checkEmpty();
  if (gone) showUndo('Arrow deleted', ()=>{ arrows.push(gone); persistArrows(); renderAllArrows(); checkEmpty(); });
}

function renderArrowToolbar(a, g) {
  // Remove old toolbar
  document.getElementById('__arrow_toolbar__')?.remove();

  const toolbar = document.createElement('div');
  toolbar.id = '__arrow_toolbar__';
  toolbar.style.cssText = `
    position:fixed;background:#fff;border:1px solid #E5E3DC;border-radius:10px;
    padding:5px 8px;display:flex;align-items:center;gap:6px;
    box-shadow:0 2px 12px rgba(0,0,0,.12);z-index:910;font-family:-apple-system,sans-serif;
    font-size:11px;
  `;

  // Position toolbar at midpoint of arrow
  const rect = canvas.getBoundingClientRect();
  const mx = (a.x1+a.x2)/2*vp.scale + vp.x + rect.left;
  const my = (a.y1+a.y2)/2*vp.scale + vp.y + rect.top - 44;
  toolbar.style.left = Math.max(8, Math.min(window.innerWidth-200, mx-80)) + 'px';
  toolbar.style.top  = Math.max(60, my) + 'px';

  // Color swatches
  const COLORS = ['#888','#555','#534AB7','#E24B4A','#BA7517','#185FA5','#111'];
  COLORS.forEach(c => {
    const sw = document.createElement('div');
    sw.style.cssText = `width:14px;height:14px;border-radius:50%;background:${c};cursor:pointer;border:2px solid ${a.color===c||(!a.color&&c==='#888')?'#111':'transparent'};flex-shrink:0;`;
    sw.title = 'Arrow color';
    sw.addEventListener('click', e => { e.stopPropagation(); a.color=c; renderAllArrows(); persistArrows(); });
    toolbar.appendChild(sw);
  });

  // Divider
  const div = document.createElement('div');
  div.style.cssText = 'width:1px;height:16px;background:#E5E3DC;flex-shrink:0;';
  toolbar.appendChild(div);

  // Solid / dashed toggle
  const styleBtn = document.createElement('button');
  styleBtn.style.cssText = 'background:none;border:1px solid #ddd;border-radius:5px;padding:2px 7px;cursor:pointer;font-size:10px;color:#555;';
  styleBtn.textContent = a.style==='dashed' ? '— Solid' : '- - Dash';
  styleBtn.addEventListener('click', e => { e.stopPropagation(); a.style=a.style==='dashed'?'solid':'dashed'; renderAllArrows(); persistArrows(); });
  toolbar.appendChild(styleBtn);

  // Label button
  const lblBtn = document.createElement('button');
  lblBtn.style.cssText = 'background:none;border:1px solid #ddd;border-radius:5px;padding:2px 7px;cursor:pointer;font-size:10px;color:#555;';
  lblBtn.textContent = a.label ? '✏️ Edit label' : '+ Label';
  lblBtn.addEventListener('click', e => {
    e.stopPropagation();
    toolbar.remove();
    editArrowLabel(a, arrowSvg.querySelector(`g[data-aid="${a.id}"]`));
  });
  toolbar.appendChild(lblBtn);

  // Delete
  const del = document.createElement('button');
  del.style.cssText = 'background:none;border:1px solid #F7C1C1;border-radius:5px;padding:2px 7px;cursor:pointer;font-size:10px;color:#E24B4A;';
  del.textContent = '✕ Delete';
  del.addEventListener('click', e => { e.stopPropagation(); toolbar.remove(); deleteArrow(a.id); });
  toolbar.appendChild(del);

  document.body.appendChild(toolbar);

  // Close toolbar on outside click
  setTimeout(() => {
    const away = e => {
      if (!toolbar.contains(e.target)) {
        toolbar.remove();
        document.removeEventListener('mousedown', away);
      }
    };
    document.addEventListener('mousedown', away);
  }, 50);
}

function calcArrowPath(x1,y1,x2,y2) {
  const dx=x2-x1, dy=y2-y1;
  const mx=x1+dx/2, my=y1+dy/2;
  return `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
}

function renderAllArrows() {
  arrowSvg.querySelectorAll('g[data-aid]').forEach(g=>g.remove());
  arrows.forEach(a=>renderArrow(a));
}

function updateArrowsForCard(cardId) {
  arrows.filter(a=>a.fromCard===cardId||a.toCard===cardId).forEach(a=>{
    const c=cards[cardId]; if(!c) return;
    const cx=(c.data.x||0)+(c.data.w||280)/2;
    const cy=(c.data.y||0)+(c.el.offsetHeight||120)/2;
    if(a.fromCard===cardId){a.x1=cx;a.y1=cy;}
    if(a.toCard===cardId){a.x2=cx;a.y2=cy;}
    const g=arrowSvg.querySelector(`g[data-aid="${a.id}"]`);
    if(g){g.remove();renderArrow(a);}
  });
}

function editArrowLabel(a, g) {
  const inp=document.createElement('input');
  inp.className='arrow-label-input';
  inp.value=a.label||'';
  inp.placeholder='Label…';
  const mx=(a.x1+a.x2)/2, my=(a.y1+a.y2)/2;
  const rect=canvas.getBoundingClientRect();
  inp.style.left=(mx*vp.scale+vp.x+rect.left)+'px';
  inp.style.top=(my*vp.scale+vp.y+rect.top-16)+'px';
  document.body.appendChild(inp);
  inp.focus(); inp.select();
  const done=()=>{ a.label=inp.value; inp.remove(); g.remove(); renderArrow(a); persistArrows(); };
  inp.addEventListener('keydown',e=>{ if(e.key==='Enter'||e.key==='Escape')done(); });
  inp.addEventListener('blur',done);
}

// ── Zoom + pan ────────────────────────────────────────────────────────────────
canvas.addEventListener('wheel',(e)=>{
  e.preventDefault();
  // calm, proportional zoom: small trackpad deltas -> small steps (pinch is a touch livelier)
  let dy=e.deltaMode===1?e.deltaY*16:e.deltaY;
  dy=Math.max(-40,Math.min(40,dy));
  const k=e.ctrlKey?0.006:0.0016;
  const delta=Math.exp(-dy*k);
  const rect=canvas.getBoundingClientRect();
  const ox=e.clientX-rect.left, oy=e.clientY-rect.top;
  const ns=Math.max(0.15,Math.min(4,vp.scale*delta));
  const f=ns/vp.scale;
  vp.x=ox-(ox-vp.x)*f; vp.y=oy-(oy-vp.y)*f;
  vp.scale=ns;
  applyVp();
},{passive:false});

document.getElementById('zoomInBtn').addEventListener('click',()=>{vp.scale=Math.min(4,vp.scale*1.15);applyVp();});
document.getElementById('zoomOutBtn').addEventListener('click',()=>{vp.scale=Math.max(0.15,vp.scale/1.15);applyVp();});

document.getElementById('fitBtn').addEventListener('click',()=>{
  const vals=[...Object.values(cards),...Object.values(frames)];
  if(!vals.length) return;
  const rect=canvas.getBoundingClientRect();
  const minX=Math.min(...vals.map(c=>c.data.x||0))-30;
  const minY=Math.min(...vals.map(c=>c.data.y||0))-30;
  const maxX=Math.max(...vals.map(c=>(c.data.x||0)+(c.data.w||280)))+30;
  const maxY=Math.max(...vals.map(c=>(c.data.y||0)+(c.el.offsetHeight||c.data.h||180)))+30;
  vp.scale=Math.min(2,Math.min((rect.width-60)/(maxX-minX),(rect.height-60)/(maxY-minY)));
  vp.x=(rect.width-(maxX-minX)*vp.scale)/2-minX*vp.scale;
  vp.y=(rect.height-(maxY-minY)*vp.scale)/2-minY*vp.scale;
  applyVp();
});

function applyVp() { world.style.transform=`translate(${vp.x}px,${vp.y}px) scale(${vp.scale})`; }
function screenToWorld(sx,sy) { const r=canvas.getBoundingClientRect(); return{x:(sx-r.left-vp.x)/vp.scale,y:(sy-r.top-vp.y)/vp.scale}; }

function rebuildCard(id) {
  if(!cards[id]) return;
  const{el,data}=cards[id];
  const rh=el.querySelector('.rhandle');
  const acts=el.querySelector('.cactions');
  while(el.firstChild) el.removeChild(el.firstChild);
  el.insertAdjacentHTML('afterbegin',buildInner(data));
  ensureTagRow(el,data);
  el.appendChild(rh); el.appendChild(acts);
  el.style.background=data.bgColor||'';
  persist(id);
}

// Sticky colours: click a dot on a selected sticky note to recolour it.
world.addEventListener('click', e => {
  const dot = e.target.closest('.sdot'); if (!dot) return;
  e.stopPropagation();
  const card = dot.closest('.card'); if (!card) return;
  const id = card.dataset.id, c = cards[id]; if (!c) return;
  c.data.bgColor = dot.dataset.c;
  c.el.style.background = dot.dataset.c;
  card.querySelectorAll('.sdot').forEach(s => s.classList.toggle('on', s.dataset.c === dot.dataset.c));
  persist(id);
});

// ── Board modal ───────────────────────────────────────────────────────────────
document.getElementById('boardSelBtn').addEventListener('click',()=>{renderBmList();document.getElementById('bmodal').classList.add('on');});
document.getElementById('aiBoardBtn').addEventListener('click',()=>{
  window.ShelfAI.toggleBoard(boardAIOpts());
});

// What the board's Ask panel can see: every text card (or just the selected ones), numbered.
function boardAIOpts(){
  return {
    getBoard: () => ({ id: activeBoardId, name: (boards.find(b=>b.id===activeBoardId)||{}).name || 'My Board' }),
    getItems: () => Object.values(cards).map(c=>c.data),
    getCards: () => {
      const sel=new Set([...(multi||[]), ...(selected&&cards[selected]?[selected]:[])].filter(id=>cards[id]));
      return Object.values(cards).map(c=>c.data).filter(d=>d.type!=='frame')
        .sort((a,b)=>((a.y||0)-(b.y||0))||((a.x||0)-(b.x||0)))
        .map(d=>({ id:d.id, type:d.type||'note', title:(d.title||'').slice(0,100), text:cardPlainText(d).slice(0,700),
                   tags:(d.tags||[]).filter(Boolean), source:d.sourceTitle||d.sourceUrl||'', selected:sel.has(d.id) }));
    },
    focus: focusCard
  };
}
function focusCard(id){
  const c=cards[id]; if(!c) return;
  const rect=canvas.getBoundingClientRect();
  const d=c.data, h=c.el.offsetHeight||180;
  vp.x=rect.width/2-((d.x||0)+(d.w||280)/2)*vp.scale;
  vp.y=rect.height/2-((d.y||0)+h/2)*vp.scale;
  applyVp(); select(id);
  c.el.animate([{boxShadow:'0 0 0 0 rgba(83,74,183,.7)'},{boxShadow:'0 0 0 14px rgba(83,74,183,0)'}],{duration:900,iterations:2});
}

// ── AI tag all: read every untagged card and add tags, so search works board-wide ──
let tagging=false;
async function aiTagAll(){
  if(tagging) return;
  const targets=Object.values(cards).filter(c=>{
    const d=c.data;
    if(d.type==='frame'||d.type==='template') return false;
    if((d.tags||[]).filter(Boolean).length) return false;     // skip already-tagged
    return cardPlainText(d).trim().length>=10;                 // skip too-short/empty (e.g. image-only)
  });
  if(!targets.length){ notify('Nothing to tag — every card is already tagged or too short'); return; }
  if(!(await window.ShelfAI.hasKey())){ notify('Add your AI API key in ✨ AI first'); window.ShelfAI.openBoard(boardAIOpts()); return; }

  tagging=true;
  const btn=document.getElementById('tagAllBtn'); const label=btn.innerHTML; btn.disabled=true;
  const sleep=ms=>new Promise(res=>setTimeout(res,ms));
  // One request per chunk of cards — not one per card. A whole board is usually a single
  // call, so there's little chance of hitting the per-minute rate limit at all.
  const CHUNK=40;
  const chunks=[];
  for(let i=0;i<targets.length;i+=CHUNK) chunks.push(targets.slice(i,i+CHUNK));
  let done=0,failed=0,stopped=false;

  for(let ci=0;ci<chunks.length;ci++){
    const group=chunks[ci].filter(c=>cards[c.data.id]);     // drop any removed mid-run
    if(!group.length) continue;
    const items=group.map(c=>({ id:c.data.id, text:cardPlainText(c.data).slice(0,800) }));

    // Retry this chunk across rate-limit (429) stalls. Only a genuinely fatal error
    // (bad key, bad request) ends the run — a per-minute quota does not.
    let r, tries=0;
    while(true){
      btn.textContent = chunks.length>1 ? ('Tagging group '+(ci+1)+'/'+chunks.length+'…') : ('Tagging '+items.length+' cards…');
      r=await window.ShelfAI.suggestTagsBatch(items);
      if(r.ok || !r.rateLimited || tries>=5) break;
      tries++;
      const wait=Math.max(r.retryAfterMs||0, Math.min(60000, 15000*tries)); // honor server, else backoff 15→60s
      btn.textContent='Rate limit — waiting '+Math.round(wait/1000)+'s…';
      await sleep(wait);
    }

    if(r.ok){
      for(const c of group){
        if(!cards[c.data.id]) continue;
        const tags=r.map[c.data.id]||[];
        if(!tags.length) continue;
        c.data.tags=Array.from(new Set([...(c.data.tags||[]), ...tags])).slice(0,8);
        await send({ type:'UPDATE_ITEM', id:c.data.id, patch:{ tags:c.data.tags } });
        rebuildCard(c.data.id); done++;
      }
    } else {
      failed+=group.length;
      if(r.error==='no-key'){ stopped=true; break; }
      if(r.rateLimited){ stopped=true; notify('Rate limit persisted — stopped after '+done+' tagged. Try again in a minute.'); break; }
      if(r.fatal){ stopped=true; notify('AI error: '+r.error); break; } // auth/bad request: stop, don't hammer
    }
    if(ci<chunks.length-1) await sleep(900); // brief pace between chunks
  }
  btn.disabled=false; btn.innerHTML=label; tagging=false;
  buildTagCloud();
  if(!stopped) notify(`Tagged ${done} card${done===1?'':'s'}`+(failed?`, ${failed} failed`:''));
}
document.getElementById('tagAllBtn').addEventListener('click',aiTagAll);

// ── Search: filter the canvas live + a clickable tag cloud ──────────────────────
let activeTag=null;
const searchInput=document.getElementById('searchInput');
const searchWrap=document.getElementById('searchWrap');
const tagCloud=document.getElementById('tagCloud');

function cardHaystack(d){ return (cardPlainText(d)+' '+(d.tags||[]).join(' ')+' '+(d.title||'')).toLowerCase(); }

function applySearch(){
  const q=(searchInput.value||'').trim().toLowerCase();
  searchWrap.classList.toggle('has-query', !!q || !!activeTag);
  const anyFilter=!!q||!!activeTag;
  Object.values(cards).forEach(c=>{
    const d=c.data;
    let hit=true;
    if(anyFilter){
      const hay=cardHaystack(d);
      const textHit=!q||hay.includes(q);
      const tagHit=!activeTag||(d.tags||[]).map(t=>String(t).toLowerCase()).includes(activeTag);
      hit=textHit&&tagHit;
    }
    c.el.classList.toggle('search-dim', anyFilter && !hit);
    c.el.classList.toggle('search-hit', anyFilter && hit);
  });
}
function clearSearch(){ searchInput.value=''; activeTag=null; applySearch(); buildTagCloud(); }

function buildTagCloud(){
  const counts={};
  Object.values(cards).forEach(c=>(c.data.tags||[]).forEach(t=>{ const k=String(t).toLowerCase(); if(k) counts[k]=(counts[k]||0)+1; }));
  const tags=Object.keys(counts).sort((a,b)=>counts[b]-counts[a]||a.localeCompare(b));
  if(!tags.length){ tagCloud.innerHTML='<div class="tc-empty">No tags yet. Use <b>Tag all</b> to let AI tag your cards.</div>'; return; }
  tagCloud.innerHTML='<div class="tc-lbl">Filter by tag</div>'+tags.map(t=>
    `<span class="tc-chip${t===activeTag?' on':''}" data-tag="${esc(t)}">#${esc(t)}<span class="tc-n">${counts[t]}</span></span>`).join('');
}
tagCloud.addEventListener('click',e=>{
  const chip=e.target.closest('.tc-chip'); if(!chip) return;
  const t=chip.dataset.tag;
  activeTag=(activeTag===t)?null:t;   // toggle
  buildTagCloud(); applySearch();
});
searchInput.addEventListener('input',applySearch);
searchInput.addEventListener('focus',()=>{ buildTagCloud(); tagCloud.classList.add('on'); });
searchInput.addEventListener('keydown',e=>{ if(e.key==='Escape'){ if(searchInput.value||activeTag) clearSearch(); else searchInput.blur(); e.stopPropagation(); }});
document.getElementById('searchClear').addEventListener('click',()=>{ clearSearch(); searchInput.focus(); });
document.addEventListener('click',e=>{ if(!e.target.closest('#searchWrap')) tagCloud.classList.remove('on'); });
document.getElementById('bmClose').addEventListener('click',()=>document.getElementById('bmodal').classList.remove('on'));
document.getElementById('bmodal').addEventListener('click',e=>{if(e.target===document.getElementById('bmodal'))document.getElementById('bmodal').classList.remove('on');});

function renderBmList() {
  const list=document.getElementById('bmList');
  const canDelete=boards.length>1;
  list.innerHTML=boards.map(b=>`<div class="bmrow${b.id===activeBoardId?' on':''}" data-id="${esc(b.id)}"><span class="bm-name">${esc(b.name)}</span>${canDelete?'<button class="bm-del" title="Delete board" aria-label="Delete board">🗑</button>':''}</div>`).join('');
  list.querySelectorAll('.bmrow').forEach(el=>{
    el.addEventListener('click',async()=>{activeBoardId=el.dataset.id;await send({type:'SET_BOARD',id:activeBoardId});document.getElementById('bmodal').classList.remove('on');updateBoardLabel();init();});
    const del=el.querySelector('.bm-del');
    if(!del) return;
    del.addEventListener('click',e=>{
      e.stopPropagation();
      const b=boards.find(x=>x.id===el.dataset.id); if(!b) return;
      // inline confirmation inside the row
      el.classList.add('confirm');
      el.innerHTML=`<span class="bm-name">Delete “${esc(b.name)}” and everything on it?</span><button class="bm-yes">Delete</button><button class="bm-no">Cancel</button>`;
      el.querySelector('.bm-no').addEventListener('click',ev=>{ ev.stopPropagation(); renderBmList(); });
      el.querySelector('.bm-yes').addEventListener('click',async ev=>{
        ev.stopPropagation();
        const r=await send({type:'DELETE_BOARD',id:b.id});
        if(!r.ok){ notify('You need at least one board'); renderBmList(); return; }
        boards=boards.filter(x=>x.id!==b.id);
        activeBoardId=r.activeBoardId;
        document.getElementById('bmodal').classList.remove('on');
        updateBoardLabel(); renderBmList(); await init();
        showUndo(`Board “${b.name}” deleted`,async()=>{
          await send({type:'RESTORE_BOARD',payload:{board:r.board,index:r.index,items:r.items,arrows:r.arrows,wasActive:r.wasActive}});
          await init();
        });
      });
    });
  });
}
document.getElementById('bmCreate').addEventListener('click',async()=>{
  const name=document.getElementById('bmName').value.trim(); if(!name)return;
  const r=await send({type:'CREATE_BOARD',name}); if(!r.ok)return;
  boards.push(r.board); activeBoardId=r.board.id;
  document.getElementById('bmName').value='';
  document.getElementById('bmodal').classList.remove('on');
  updateBoardLabel(); init();
});

// ── Export HTML ───────────────────────────────────────────────────────────────
document.getElementById('exportHtmlBtn').addEventListener('click',()=>{
  const vals=Object.values(cards);
  if(!vals.length){notify('Nothing on the board yet');return;}
  const boardName=document.getElementById('boardLabel').textContent;
  const minX=Math.min(...vals.map(c=>c.data.x||0))-20;
  const minY=Math.min(...vals.map(c=>c.data.y||0))-20;
  const W=Math.max(...vals.map(c=>(c.data.x||0)+(c.data.w||280)))-minX+40;
  const H=Math.max(...vals.map(c=>(c.data.y||0)+(c.el.offsetHeight||180)))-minY+40;
  const cardsHtml=vals.map(({data:d,el})=>{
    const inner=el.querySelector('.card-body');
    return `<div style="position:absolute;left:${(d.x||0)-minX}px;top:${(d.y||0)-minY}px;width:${d.w||280}px;background:${d.bgColor||'#fff'};border:1.5px solid #E5E3DC;border-radius:12px;padding:11px 12px 12px;font-family:system-ui,sans-serif;box-shadow:0 1px 4px rgba(0,0,0,.08);display:flex;flex-direction:column;gap:7px">${inner?inner.innerHTML:''}</div>`;
  }).join('');
  // add arrow SVG
  const svgArrows=arrows.map(a=>`<path d="${calcArrowPath(a.x1-minX,a.y1-minY,a.x2-minX,a.y2-minY)}" stroke="#888" stroke-width="2" fill="none" marker-end="url(#ah)"/>${a.label?`<text x="${((a.x1+a.x2)/2-minX)}" y="${((a.y1+a.y2)/2-minY-6)}" font-size="11" fill="#666" text-anchor="middle">${esc(a.label)}</text>`:''}`).join('');
  const html=`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${esc(boardName)} — Shelf</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{background:#F0EDE6;font-family:system-ui,sans-serif;padding:32px}
h1{font-size:22px;font-weight:800;font-style:italic;color:#111;margin-bottom:24px}
.board{position:relative;width:${W}px;height:${H}px;margin:0 auto}
.card-badge{display:inline-block;font-size:8px;padding:2px 6px;border-radius:99px;font-family:monospace;background:#F3F2EE;color:#333;border:1px solid #D3D1C7;margin-bottom:3px}
.card-title{font-size:13px;font-weight:600;color:#111;line-height:1.4;word-break:break-word}
.card-tags{display:flex;gap:3px;flex-wrap:wrap}
.ctag{font-size:8px;padding:2px 6px;border-radius:99px;background:#F3F2EE;border:1px solid #D3D1C7;color:#333;font-family:monospace}
.card-img{width:100%;border-radius:7px;display:block;max-height:260px;object-fit:contain}
.editable-text,.sticky-ta{font-size:13px;line-height:1.65;color:#444;word-break:break-word;white-space:pre-wrap;background:transparent;border:none;width:100%;font-family:inherit}
.link-href{font-size:10px;color:#378ADD;word-break:break-all}
.card-note-lbl{font-size:11px;color:#aaa;border-top:1px solid #f0f0f0;padding-top:5px;margin-top:3px}
.link-icon{font-size:18px}.link-domain{font-size:10px;color:#aaa;font-family:monospace}
.tpl-row{display:flex;align-items:baseline;gap:6px;margin:2px 0}
.tpl-lbl{font-size:10px;color:#aaa;min-width:52px;font-weight:600;text-transform:uppercase;letter-spacing:.04em}
.tpl-val{font-size:12px;color:#333;flex:1}
</style></head><body>
<h1>shelf. — ${esc(boardName)}</h1>
<div class="board">
<svg style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none" xmlns="http://www.w3.org/2000/svg">
<defs><marker id="ah" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0,8 3,0 6" fill="#888"/></marker></defs>
${svgArrows}
</svg>
${cardsHtml}</div></body></html>`;
  const blob=new Blob([html],{type:'text/html'});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a'); a.href=url; a.download=exportBase()+'-whiteboard.html'; a.click();
  URL.revokeObjectURL(url);
});

// ── Export JSON ───────────────────────────────────────────────────────────────
document.getElementById('exportJsonBtn').addEventListener('click',()=>{
  const vals=Object.values(cards);
  if(!vals.length){notify('Nothing on the board yet');return;}
  const boardName=document.getElementById('boardLabel').textContent;
  const data={ app:'shelf', format:2, name:boardName, exportedAt:new Date().toISOString(), version:'shelf-5.0',
    items:[...Object.values(cards).map(c=>c.data),...Object.values(frames).map(f=>f.data)],
    cards:vals.map(({data:d})=>({ id:d.id,type:d.type,x:d.x,y:d.y,width:d.w,text:d.text||'',title:d.title||'',note:d.note||'',url:d.url||d.sourceUrl||'',source:d.source,tags:d.tags||[],bgColor:d.bgColor||'#ffffff',fontColor:d.fontColor||'',fontSize:d.fontSize||13,fontFamily:d.fontFamily||'',bold:!!d.bold,italic:!!d.italic,fields:d.fields||[],hasImage:!!(d.imageData||d.imageUrl),imageUrl:d.imageUrl||'',createdAt:d.createdAt })),
    sequence:sequenceItems().map((d,i)=>({order:i+1,type:d.type,capturedAt:d.createdAt?new Date(d.createdAt).toISOString():'',text:d.hlText||d.text||'',title:d.title||'',note:d.note||'',url:d.url||d.sourceUrl||'',pageTitle:d.sourceTitle||'',imageData:d.imageData||'',imageUrl:d.imageUrl||'',tags:d.tags||[]})),
    arrows, frames:Object.values(frames).map(({data:d})=>({id:d.id,x:d.x,y:d.y,width:d.w,height:d.h,title:d.title||''}))
  };
  const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a'); a.href=url; a.download=exportBase()+'-backup.json'; a.click();
  URL.revokeObjectURL(url);
});

// ── Live reload ───────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg)=>{ if(msg.type==='RELOAD') init(); });

// ── Boot ──────────────────────────────────────────────────────────────────────
init();

// ── Smart tidy (Reset Grid): keeps YOUR organisation, only cleans it up ──────
// Columns stay where they are, order inside each column stays, sections keep
// their cards. Only spacing, alignment and overlaps are fixed.
document.getElementById('resetLayoutBtn').addEventListener('click', async () => {
  const cs=Object.values(cards), fs=Object.values(frames);
  if (!cs.length && !fs.length) return;
  deselect();
  const snap={
    cards:cs.map(c=>({id:c.data.id,x:c.data.x,y:c.data.y,w:c.data.w})),
    frames:fs.map(f=>({id:f.data.id,x:f.data.x,y:f.data.y,w:f.data.w,h:f.data.h})),
    arrows:JSON.parse(JSON.stringify(arrows)), vp:{...vp}
  };
  const GAP=24, SNAP=10, COLTOL=140;
  const snapN=n=>Math.round(n/SNAP)*SNAP;
  // units = sections (carrying their cards) and loose cards, at their CURRENT spots
  const claimed=new Set(), units=[];
  fs.forEach(f=>{
    const inside=cardsInFrame(f.data).filter(c=>!claimed.has(c.data.id));
    inside.forEach(c=>claimed.add(c.data.id));
    units.push({frame:f,inside,x:f.data.x||0,y:f.data.y||0,w:f.data.w||320,h:f.data.h||240});
  });
  cs.filter(c=>!claimed.has(c.data.id)).forEach(c=>
    units.push({card:c,x:c.data.x||0,y:c.data.y||0,w:c.data.w||280,h:c.el.offsetHeight||100}));

  // 1) find the columns you already have (left edges within COLTOL of each other)
  units.sort((a,b)=>a.x-b.x);
  const cols=[];
  units.forEach(u=>{
    const last=cols[cols.length-1];
    if (last && u.x-last.x0<=COLTOL) last.list.push(u); else cols.push({x0:u.x,list:[u]});
  });
  // 2) place columns: keep their x, but never let a wide column run into the next
  let prevRight=-Infinity;
  cols.forEach(col=>{
    col.x=Math.max(snapN(Math.min(...col.list.map(u=>u.x))), prevRight===-Infinity?-Infinity:prevRight+GAP);
    col.w=Math.max(...col.list.map(u=>u.w));
    prevRight=col.x+col.w;
  });
  // 3) inside each column: same order (top to bottom), even gaps, aligned left edge
  const move=(u,nx,ny)=>{
    const dx=nx-u.x, dy=ny-u.y;
    if (u.frame) {
      const f=u.frame.data; f.x=nx; f.y=ny;
      u.frame.el.style.left=nx+'px'; u.frame.el.style.top=ny+'px';
      u.inside.forEach(c=>{ c.data.x=(c.data.x||0)+dx; c.data.y=(c.data.y||0)+dy;
        c.el.style.left=c.data.x+'px'; c.el.style.top=c.data.y+'px'; });
    } else {
      const c=u.card; c.data.x=nx; c.data.y=ny; c.el.style.left=nx+'px'; c.el.style.top=ny+'px';
    }
  };
  let maxBottom=0;
  cols.forEach(col=>{
    col.list.sort((a,b)=>(a.y-b.y)||(a.x-b.x));
    let y=snapN(Math.max(40,col.list[0].y));
    col.list.forEach(u=>{ move(u,col.x,y); y+=u.h+GAP; });
    maxBottom=Math.max(maxBottom,y);
  });
  Object.keys(cards).forEach(id=>updateArrowsForCard(id));
  // Register undo + light up the Undo button NOW, before the (possibly slow) persistence.
  showUndo('Grid tidied — your columns & order kept', async ()=>{
    snap.cards.forEach(o=>{ const c=cards[o.id]; if(!c) return; c.data.x=o.x;c.data.y=o.y;c.data.w=o.w; c.el.style.left=o.x+'px';c.el.style.top=o.y+'px'; if(o.w) c.el.style.width=o.w+'px'; });
    snap.frames.forEach(o=>{ const f=frames[o.id]; if(!f) return; Object.assign(f.data,{x:o.x,y:o.y,w:o.w,h:o.h}); Object.assign(f.el.style,{left:o.x+'px',top:o.y+'px',width:o.w+'px',height:o.h+'px'}); });
    arrows=snap.arrows; renderAllArrows();
    vp=snap.vp; applyVp();
    for (const o of snap.cards) await persist(o.id);
    for (const o of snap.frames) await persistFrame(o.id);
    await persistArrows();
  }, 30000);

  for (const c of cs) await persist(c.data.id);
  for (const f of fs) await persistFrame(f.data.id);
  await persistArrows();
  await send({ type:'SET_LAYOUT_BELOW', y:maxBottom+GAP });
});

// ── Export menu + sequential notes document ──────────────────────────────────
const exportMenu=document.getElementById('exportMenu');
document.getElementById('exportBtn').addEventListener('click',e=>{ e.stopPropagation(); exportMenu.classList.toggle('on'); });
document.addEventListener('click',e=>{ if(!e.target.closest('#exportWrap')) exportMenu.classList.remove('on'); });
exportMenu.addEventListener('click',()=>exportMenu.classList.remove('on'));

function sequenceItems() {
  return Object.values(cards).map(c=>c.data)
    .filter(d=>d.type!=='frame')
    .sort((a,b)=>(a.createdAt||0)-(b.createdAt||0));
}
function fmtFull(ts){ return new Date(ts||Date.now()).toLocaleString([],{year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}); }
function entryTitle(d){
  const t={screenshot:'Screenshot',image:'Image',link:'Link',text:'Note',sticky:'Sticky note',template:'Template',highlight:'Highlight',highlights:'Highlights'}[d.type]||d.type;
  return t;
}
function entryHtml(d,i){
  const src=d.sourceUrl||d.url||'';
  const meta=`<div class="meta"><span class="n">${i+1}</span><span class="ty">${entryTitle(d)}</span> · ${esc(fmtFull(d.createdAt))}${src?` · <a href="${esc(safeUrl(src))}">${esc(domain(src))}</a>`:''}</div>`;
  let body='';
  const img=d.imageData||d.imageUrl;
  if (d.type==='highlight') {
    body=`<blockquote>${esc(d.hlText||d.text||'').replace(/\n/g,'<br>')}</blockquote>${d.sourceTitle?`<div class="st">${esc(d.sourceTitle)}</div>`:''}`;
  } else if (d.type==='link') {
    body=`<p><a href="${esc(safeUrl(d.url||''))}">${esc(d.title||d.url||'')}</a></p>`;
  } else if (d.type==='template') {
    body=(d.fields||[]).map(f=>`<p><b>${esc(f.label||f.key||'')}:</b> ${esc(f.value||'')}</p>`).join('');
  } else if (img && (d.type==='screenshot'||d.type==='image')) {
    body=`${d.title?`<h3>${esc(d.title)}</h3>`:''}<img src="${esc(img)}" alt="">`;
  } else {
    body=`<p>${d.html?cleanRich(d.html):esc(d.text||d.title||'').replace(/\n/g,'<br>')}</p>`;
  }
  if (d.note) body+=`<p class="note">${esc(d.note)}</p>`;
  if ((d.tags||[]).length) body+=`<div class="tags">${d.tags.map(t=>'#'+esc(t)).join(' ')}</div>`;
  return `<section class="entry">${meta}${body}</section>`;
}
function buildDocument(forWord) {
  const items=sequenceItems();
  const name=document.getElementById('boardLabel').textContent;
  const css=`body{font-family:Calibri,system-ui,-apple-system,sans-serif;color:#222;max-width:780px;margin:32px auto;padding:0 20px;line-height:1.55}
h1{font-size:26px;margin:0 0 4px}.sub{color:#888;font-size:12px;margin-bottom:24px}
.entry{border-top:1px solid #e5e3dc;padding:14px 0;page-break-inside:avoid}
.meta{font-size:11px;color:#888;margin-bottom:6px}.n{display:inline-block;background:#111;color:#fff;border-radius:99px;padding:0 7px;margin-right:6px;font-weight:700}
.ty{font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#555}
img{max-width:100%;border:1px solid #e5e3dc;border-radius:6px}h3{font-size:14px;margin:4px 0}
blockquote{margin:4px 0;padding:6px 12px;border-left:4px solid #FFE066;background:#fffdf0;font-style:italic}
.st{font-size:11px;color:#999}.note{color:#666;font-size:13px}.tags{font-size:11px;color:#333}a{color:#185FA5}
@media print{body{margin:0;max-width:none}}`;
  const head=forWord
    ?`<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>${esc(name)}</title><style>${css}</style></head>`
    :`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(name)} — Shelf</title><style>${css}</style></head>`;
  return `${head}<body><h1>${esc(name)}</h1><div class="sub">Shelf · ${items.length} item${items.length===1?'':'s'} in the order captured · exported ${esc(fmtFull())}</div>${items.map(entryHtml).join('')}</body></html>`;
}
function downloadBlob(content,type,filename){
  const url=URL.createObjectURL(new Blob([content],{type}));
  const a=document.createElement('a'); a.href=url; a.download=filename; a.click();
  setTimeout(()=>URL.revokeObjectURL(url),2000);
}
function exportBase(){ return 'shelf-'+slug(document.getElementById('boardLabel').textContent); }
function needItems(){ if(!sequenceItems().length){notify('Nothing on the board yet');return false;} return true; }
document.getElementById('exportDocHtmlBtn').addEventListener('click',()=>{ if(needItems()) downloadBlob(buildDocument(false),'text/html',exportBase()+'-notes.html'); });
document.getElementById('exportDocBtn').addEventListener('click',()=>{ if(needItems()) downloadBlob('﻿'+buildDocument(true),'application/msword',exportBase()+'-notes.doc'); });
document.getElementById('exportPdfBtn').addEventListener('click',()=>{
  if(!needItems()) return;
  // print the document in a hidden frame; choose "Save as PDF" in the print dialog
  const fr=document.createElement('iframe');
  fr.style.cssText='position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(fr);
  fr.onload=()=>{ setTimeout(()=>{ fr.contentWindow.focus(); fr.contentWindow.print(); setTimeout(()=>fr.remove(),60000); },400); };
  fr.srcdoc=buildDocument(false);
});


// ── Highlights: remove a single highlight from its card ───────────────────────
world.addEventListener('click', async (e) => {
  if (!e.target.classList.contains('hl-x')) return;
  e.stopPropagation();
  const row=e.target.closest('.hl-row'), card=e.target.closest('.card');
  if (!row||!card||!cards[card.dataset.id]) return;
  const id=card.dataset.id, d=cards[id].data;
  d.hls=(d.hls||[]).filter(h=>h.id!==row.dataset.hid);
  if (!d.hls.length) removeCard(id); else rebuildCard(id);
});

// ── Back to the web page ──────────────────────────────────────────────────────
async function refreshBack() {
  const r = await send({ type:'GET_LAST_TAB' });
  const btn = document.getElementById('backBtn');
  if (r && r.ok && r.tab) {
    btn.style.display = 'flex';
    document.getElementById('backLbl').textContent = 'Back to ' + (domain(r.tab.url) || 'page');
    btn.title = r.tab.title || r.tab.url;
  } else btn.style.display = 'none';
}
document.getElementById('backBtn').addEventListener('click', async () => {
  const r = await send({ type:'GO_BACK' });
  if (!r.ok) notify('No previous web page found yet');
});
window.addEventListener('focus', refreshBack);


// ── Tidy: stack the cards inside a section top-to-bottom, in their current order ──
async function arrangeFrame(id) {
  if (!frames[id]) return;
  const f=frames[id].data;
  const inside=cardsInFrame(f).sort((a,b)=>((a.data.y||0)-(b.data.y||0))||((a.data.x||0)-(b.data.x||0)));
  if (!inside.length) return;
  const w=(f.w||320)-40;
  let y=f.y+44;
  inside.forEach(c=>{
    c.data.x=f.x+20; c.data.w=w; c.data.y=y;
    c.el.style.width=w+'px'; c.el.style.left=c.data.x+'px'; c.el.style.top=y+'px';
    y+=c.el.offsetHeight+12;
  });
  f.h=Math.max(120,y-f.y+8);
  frames[id].el.style.height=f.h+'px';
  inside.forEach(c=>updateArrowsForCard(c.data.id));
  for (const c of inside) await persist(c.data.id);
  await persistFrame(id);
}


// ── Settle: newly auto-placed items are nudged so nothing overlays anything ──
let settling=false;
async function settleNew() {
  if (settling) return; settling=true;
  try {
    const autoC=Object.values(cards).filter(c=>c.data.auto);
    const autoF=Object.values(frames).filter(f=>f.data.auto);
    if (!autoC.length && !autoF.length) return;
    // wait for images so heights are real
    const imgs=[...world.querySelectorAll('.card img')].filter(i=>!i.complete);
    await Promise.race([Promise.all(imgs.map(i=>new Promise(r=>{i.onload=i.onerror=r;}))), new Promise(r=>setTimeout(r,2500))]);
    const GAP=16;
    const rectC=c=>({x:c.data.x||0,y:c.data.y||0,w:c.data.w||280,h:c.el.offsetHeight||120});
    const hit=(a,b)=>a.x<b.x+b.w+4&&b.x<a.x+a.w+4&&a.y<b.y+b.h+4&&b.y<a.y+a.h+4;
    // Smart slot: learn the columns you arranged, then take the first free gap
    // (top-most, left-most) that fits. Falls back to the bottom of a column.
    const pending=new Set([...autoC.map(c=>c.data.id),...autoF.map(f=>f.data.id)]);
    const findSlot=(w,h,skipIds)=>{
      const occ=[
        ...Object.values(frames).filter(f=>!pending.has(f.data.id)&&!skipIds.has(f.data.id)).map(f=>({x:f.data.x||0,y:f.data.y||0,w:f.data.w||320,h:f.data.h||240})),
        ...Object.values(cards).filter(c=>!pending.has(c.data.id)&&!skipIds.has(c.data.id)).map(rectC)
      ];
      if (!occ.length) return null;
      // columns = clusters of left edges (same idea as Reset Grid)
      const xs=occ.map(r=>r.x).sort((p,q)=>p-q), colsX=[];
      xs.forEach(x=>{ if(!colsX.length||x-colsX[colsX.length-1].x0>140) colsX.push({x0:x,sum:x,n:1}); else {const c=colsX[colsX.length-1]; c.sum+=x; c.n++;} });
      const colX=colsX.map(c=>Math.round(c.sum/c.n/10)*10);
      const top=Math.min(...occ.map(r=>r.y));
      let best=null;
      colX.forEach(cx=>{
        const ys=[top,...occ.filter(r=>r.x<cx+w&&cx<r.x+r.w).map(r=>r.y+r.h+GAP)].sort((p,q)=>p-q);
        for (const y of ys) {
          const me={x:cx,y,w,h};
          if (!occ.some(r=>hit(me,r))) { if(!best||y<best.y||(y===best.y&&cx<best.x)) best={x:cx,y}; break; }
        }
      });
      return best;
    };
    // 1) frames first: move the frame together with the cards inside it
    for (const fr of autoF.sort((a,b)=>(a.data.createdAt||0)-(b.data.createdAt||0))) {
      const f=fr.data, inside=cardsInFrame(f);
      const ids=new Set(inside.map(c=>c.data.id)); ids.add(f.id);
      const slot=findSlot(f.w||320,f.h||240,ids);
      if (slot) {
        const dx=slot.x-f.x, dy=slot.y-f.y;
        f.x+=dx; f.y+=dy; fr.el.style.left=f.x+'px'; fr.el.style.top=f.y+'px';
        inside.forEach(c=>{ c.data.x+=dx; c.data.y+=dy; c.el.style.left=c.data.x+'px'; c.el.style.top=c.data.y+'px'; });
      }
      pending.delete(f.id); inside.forEach(c=>pending.delete(c.data.id));
    }
    // 2) frames that gained auto cards: restack their contents
    const touched=new Set();
    autoC.forEach(c=>{ const fr=Object.values(frames).find(f=>cardsInFrame(f.data).includes(c)); if(fr) touched.add(fr.data.id); });
    for (const id of touched) await arrangeFrame(id);
    // 3) loose auto cards: push down until free
    const inAnyFrame=c=>Object.values(frames).some(f=>cardsInFrame(f.data).includes(c));
    const loose=autoC.filter(c=>!inAnyFrame(c)).sort((a,b)=>(a.data.createdAt||0)-(b.data.createdAt||0));
    for (const c of loose) {
      const r=rectC(c);
      const slot=findSlot(r.w,r.h,new Set([c.data.id]));
      if (slot) { c.data.x=slot.x; c.data.y=slot.y; c.el.style.left=slot.x+'px'; c.el.style.top=slot.y+'px'; }
      pending.delete(c.data.id);
      updateArrowsForCard(c.data.id);
    }
    // persist and clear flags
    for (const c of autoC){ c.data.auto=false; await send({type:'UPDATE_ITEM',id:c.data.id,patch:{x:c.data.x,y:c.data.y,auto:false}}); }
    for (const fr of autoF){ fr.data.auto=false; await send({type:'UPDATE_ITEM',id:fr.data.id,patch:{x:fr.data.x,y:fr.data.y,auto:false}}); }
    // keep the next auto-placement below everything
    const bottoms=[...Object.values(cards).map(c=>rectC(c).y+rectC(c).h),...Object.values(frames).map(f=>f.data.y+(f.data.h||240))];
    if (bottoms.length) await send({type:'SET_LAYOUT_BELOW', y:Math.max(...bottoms)+16});
  } finally { settling=false; }
}


// ── Import a Shelf backup (.json exported from this version or later) ────────
document.getElementById('importJsonBtn').addEventListener('click',()=>document.getElementById('importFile').click());
// Import creates NEW boards, so nothing already on your boards is touched.
async function importBoardData(bd, fallbackName){
  const ALLOWED=['sticky','text','link','image','screenshot','template','frame','highlight'];
  const names=new Set(boards.map(b=>b.name));
  let name=String(bd.name||fallbackName||'Imported board').slice(0,34);
  if (names.has(name)) name=name.slice(0,28)+' (imported)';
  const cr=await send({type:'CREATE_BOARD',name}); if(!cr.ok) return {n:0,bid:null};
  const bid=cr.board.id; boards.push(cr.board);
  const idMap={}; let n=0;
  for (const it of (bd.items||[])) {
    if (!it||!ALLOWED.includes(it.type)) continue;
    const nid='i'+Date.now()+Math.random().toString(36).slice(2,6); idMap[it.id]=nid;
    await send({type:'SAVE_ITEM',item:{...it,id:nid,boardId:bid,auto:false}}); n++;
  }
  const imported=(bd.arrows||[]).map(a=>({...a,id:'a'+Date.now()+Math.random().toString(36).slice(2,6),fromCard:idMap[a.fromCard]||null,toCard:idMap[a.toCard]||null}));
  if (imported.length) await send({type:'SAVE_ARROWS',boardId:bid,arrows:imported});
  return {n,bid};
}
document.getElementById('importFile').addEventListener('change',async e=>{
  const file=e.target.files[0]; e.target.value=''; if(!file) return;
  try {
    const data=JSON.parse(await file.text());
    if (data.app!=='shelf') { notify('Not a Shelf file'); return; }
    const list=Array.isArray(data.boards)?data.boards:(Array.isArray(data.items)?[data]:null);
    if (!list) { notify('Not a Shelf board file'); return; }
    let nb=0,ni=0,first=null;
    for (const bd of list) { const r=await importBoardData(bd,file.name.replace(/\.json$/i,'')); ni+=r.n; nb++; if(!first) first=r.bid; }
    if (first) await send({type:'SET_BOARD',id:first});
    document.getElementById('bmodal').classList.remove('on');
    await init(); notify(`Imported ${nb} board${nb===1?'':'s'} (${ni} items)`);
  } catch(err) { notify('Could not read that file'); }
});

// ══ Multi-select (Mural-style): marquee, shift-click, group move / resize / align ═════════════
function idleCursor(){ return arrowMode?'crosshair':(tool==='hand'||spaceDown?'grab':'default'); }

function setTool(t){
  tool=t;
  document.getElementById('toolSelect').classList.toggle('active',t==='select');
  document.getElementById('toolHand').classList.toggle('active',t==='hand');
  canvas.style.cursor=idleCursor();
}
document.getElementById('toolSelect').addEventListener('click',()=>setTool('select'));
document.getElementById('toolHand').addEventListener('click',()=>setTool('hand'));

const itemOf=id=>cards[id]||frames[id];
function rectOf(id){
  const o=itemOf(id); if(!o) return null;
  const d=o.data;
  return { x:d.x||0, y:d.y||0, w:d.w||(cards[id]?280:320), h:cards[id]?(o.el.offsetHeight||120):(d.h||240) };
}
function ensureGroupUI(){
  let box=document.getElementById('selBox');
  if(!box||!box.isConnected){
    box=document.createElement('div'); box.id='selBox';
    box.innerHTML='<div id="selHandle" title="Drag to resize everything together"></div>';
    world.appendChild(box);
    box.querySelector('#selHandle').addEventListener('mousedown',startGroupResize);
  }
  let bar=document.getElementById('groupBar');
  if(!bar){
    bar=document.createElement('div'); bar.id='groupBar';
    bar.innerHTML='<span id="gbCount"></span><i></i><button data-a="left" title="Align left edges">⇤ Left</button><button data-a="top" title="Align top edges">⤒ Top</button><button data-a="stack" title="Stack in a tidy column">☰ Stack</button><button data-a="grid" title="Arrange in a neat grid">▦ Grid</button><i></i><button data-a="dup" title="Duplicate">⧉ Duplicate</button><button data-a="del" class="danger" title="Delete">✕ Delete</button>';
    document.body.appendChild(bar);
    bar.addEventListener('mousedown',e=>e.stopPropagation());
    bar.addEventListener('click',e=>{ const b=e.target.closest('button'); if(b) groupAction(b.dataset.a); });
  }
  return {box,bar};
}
function clearMultiUI(){
  multi.forEach(id=>{ itemOf(id)?.el.classList.remove('msel'); });
  multi=new Set();
  document.getElementById('selBox')?.remove();
  document.getElementById('groupBar')?.remove();
}
function setMulti(ids){
  ids=[...new Set(ids)].filter(id=>itemOf(id));
  deselect();
  if(ids.length===0) return;
  if(ids.length===1){ select(ids[0]); return; }
  multi=new Set(ids);
  ids.forEach(id=>itemOf(id).el.classList.add('msel'));
  ensureGroupUI(); updateSelBox();
}
function updateSelBox(){
  if(multi.size<2) return;
  const {box,bar}=ensureGroupUI();
  let x0=1e9,y0=1e9,x1=-1e9,y1=-1e9;
  multi.forEach(id=>{ const r=rectOf(id); if(!r) return; x0=Math.min(x0,r.x); y0=Math.min(y0,r.y); x1=Math.max(x1,r.x+r.w); y1=Math.max(y1,r.y+r.h); });
  const P=8;
  Object.assign(box.style,{left:(x0-P)+'px',top:(y0-P)+'px',width:(x1-x0+2*P)+'px',height:(y1-y0+2*P)+'px'});
  bar.querySelector('#gbCount').textContent=multi.size+' selected';
}
// shift / ⌘ / ctrl click toggles membership; clicking inside a multi-selection drags the whole group
function multiClick(e,id){
  if(e.shiftKey||e.metaKey||e.ctrlKey){
    const cur=new Set(multi.size?multi:(selected?[selected]:[]));
    cur.has(id)?cur.delete(id):cur.add(id);
    setMulti([...cur]); e.preventDefault(); e.stopPropagation(); return true;
  }
  if(multi.size>1&&multi.has(id)){ startGroupDrag(e); return true; }
  return false;
}
// every card/section that moves with the selection (a section carries the cards inside it)
function buildMembers(){
  const m=new Map();
  multi.forEach(id=>{
    if(cards[id]) m.set(id,'c');
    else if(frames[id]){ m.set(id,'f'); cardsInFrame(frames[id].data).forEach(c=>{ if(!m.has(c.data.id)) m.set(c.data.id,'c'); }); }
  });
  return [...m.entries()].map(([id,k])=>{ const d=itemOf(id).data; return {id,k,sx:d.x||0,sy:d.y||0,sw:d.w||0,sh:d.h||0}; });
}
function placeMember(m,x,y){
  const o=itemOf(m.id); if(!o) return;
  o.data.x=x; o.data.y=y; o.el.style.left=x+'px'; o.el.style.top=y+'px';
}
async function persistMembers(list){
  for(const m of list){ m.k==='f'?await persistFrame(m.id):await persist(m.id); }
}
function startGroupDrag(e){
  isPan=false; canvas.style.cursor=idleCursor();
  groupDrag={ox:e.clientX,oy:e.clientY,m:buildMembers()};
  e.preventDefault(); e.stopPropagation();
}
function startGroupResize(e){
  e.preventDefault(); e.stopPropagation();
  const m=buildMembers();
  let x0=1e9,y0=1e9,x1=-1e9;
  multi.forEach(id=>{ const r=rectOf(id); x0=Math.min(x0,r.x); y0=Math.min(y0,r.y); x1=Math.max(x1,r.x+r.w); });
  groupResize={ox:e.clientX,x0,y0,w0:Math.max(1,x1-x0),m};
}
document.addEventListener('mousemove',e=>{
  if(groupDrag){
    const dx=(e.clientX-groupDrag.ox)/vp.scale, dy=(e.clientY-groupDrag.oy)/vp.scale;
    groupDrag.m.forEach(m=>{ placeMember(m,m.sx+dx,m.sy+dy); if(m.k==='c') updateArrowsForCard(m.id); });
    updateSelBox();
    bin.classList.add('hot');
    const o=overBin(e.clientX,e.clientY); bin.classList.toggle('over',o);
    groupDrag.m.forEach(m=>itemOf(m.id)?.el.classList.toggle('to-bin',o));
  }
  if(groupResize){
    const g=groupResize;
    const f=Math.max(0.3,Math.min(4,(g.w0+(e.clientX-g.ox)/vp.scale)/g.w0));
    g.m.forEach(m=>{
      const o=itemOf(m.id); if(!o) return;
      placeMember(m,g.x0+(m.sx-g.x0)*f,g.y0+(m.sy-g.y0)*f);
      if(m.sw){ const w=Math.max(m.k==='f'?120:140,m.sw*f); o.data.w=w; o.el.style.width=w+'px'; }
      if(m.k==='f'&&m.sh){ const h=Math.max(80,m.sh*f); o.data.h=h; o.el.style.height=h+'px'; }
      if(m.k==='c') updateArrowsForCard(m.id);
    });
    updateSelBox();
  }
  if(marquee){
    const mq=marquee, x=Math.min(mq.x0,e.clientX), y=Math.min(mq.y0,e.clientY), w=Math.abs(e.clientX-mq.x0), h=Math.abs(e.clientY-mq.y0);
    if(w>3||h>3) mq.moved=true;
    Object.assign(mq.el.style,{left:x+'px',top:y+'px',width:w+'px',height:h+'px'});
    if(mq.moved){
      const a=screenToWorld(x,y), b=screenToWorld(x+w,y+h);
      const hit=[];
      Object.keys(cards).forEach(id=>{ const r=rectOf(id); if(r.x<b.x&&r.x+r.w>a.x&&r.y<b.y&&r.y+r.h>a.y) hit.push(id); });
      Object.keys(frames).forEach(id=>{ const r=rectOf(id); if(r.x>=a.x&&r.y>=a.y&&r.x+r.w<=b.x&&r.y+r.h<=b.y) hit.push(id); });
      mq.hit=[...new Set([...mq.base,...hit])];
      setMulti(mq.hit);
    }
  }
});
document.addEventListener('mouseup',async e=>{
  if(groupDrag){
    const g=groupDrag; groupDrag=null;
    bin.classList.remove('hot','over'); document.querySelectorAll('.to-bin').forEach(n=>n.classList.remove('to-bin'));
    if(overBin(e.clientX,e.clientY)){
      g.m.forEach(m=>{ placeMember(m,m.sx,m.sy); if(m.k==='c') updateArrowsForCard(m.id); });
      await removeMany([...multi],g.m);
    } else { await persistMembers(g.m); await persistArrows(); }
  }
  if(groupResize){ const g=groupResize; groupResize=null; await persistMembers(g.m); await persistArrows(); }
  if(marquee){
    const mq=marquee; marquee=null; mq.el.remove();
    if(!mq.moved && !mq.base.length) deselect();
  }
});
function startMarquee(e){
  const el=document.createElement('div'); el.id='marquee'; document.body.appendChild(el);
  const additive=e.shiftKey||e.metaKey||e.ctrlKey;
  const base=additive?[...(multi.size?multi:(selected?[selected]:[]))]:[];
  if(!additive) deselect();
  marquee={x0:e.clientX,y0:e.clientY,el,moved:false,base};
}

// delete many at once, one undo brings everything back
async function removeMany(ids,restore){
  const snaps=[], goneArrows=[];
  ids.forEach(id=>{
    const o=itemOf(id); if(!o) return;
    const snap={...o.data}; const r=restore&&restore.find(m=>m.id===id); if(r){snap.x=r.sx;snap.y=r.sy;}
    snaps.push(snap);
    if(cards[id]) goneArrows.push(...detachArrows(id));
  });
  deselect();
  for(const sn of snaps){
    (cards[sn.id]||frames[sn.id])?.el.remove(); delete cards[sn.id]; delete frames[sn.id];
    await send({type:'DELETE_ITEM',id:sn.id});
  }
  checkEmpty();
  showUndo(`${snaps.length} items deleted`,async()=>{
    for(const sn of snaps) await send({type:'SAVE_ITEM',item:sn});
    if(goneArrows.length){ arrows.push(...goneArrows); await persistArrows(); }
    await init();
  });
}

// align / stack / grid / duplicate / delete
async function groupAction(a){
  if(a==='del'){ return removeMany([...multi]); }
  if(a==='dup'){
    const copies=[...multi].filter(id=>cards[id]).map(id=>{ const d={...cards[id].data,x:(cards[id].data.x||0)+30,y:(cards[id].data.y||0)+30}; delete d.id; delete d.zIndex; return d; });
    for(const d of copies) await send({type:'SAVE_ITEM',item:d});
    await init(); notify(`Duplicated ${copies.length} item${copies.length===1?'':'s'}`); return;
  }
  const ids=[...multi], members=buildMembers();
  const before=members.map(m=>({...m}));
  const tops=ids.map(id=>({id,r:rectOf(id)})).filter(o=>o.r);
  const moveBy=(id,dx,dy)=>{
    const inside=frames[id]?cardsInFrame(frames[id].data).map(c=>c.data.id):[];
    [id,...inside].forEach(i=>{ const o=itemOf(i); if(o) placeMember({id:i},(o.data.x||0)+dx,(o.data.y||0)+dy); });
  };
  const minX=Math.min(...tops.map(o=>o.r.x)), minY=Math.min(...tops.map(o=>o.r.y));
  if(a==='left') tops.forEach(o=>moveBy(o.id,minX-o.r.x,0));
  if(a==='top')  tops.forEach(o=>moveBy(o.id,0,minY-o.r.y));
  if(a==='stack'){
    let y=minY; tops.sort((p,q)=>p.r.y-q.r.y).forEach(o=>{ moveBy(o.id,minX-o.r.x,y-o.r.y); y+=o.r.h+16; });
  }
  if(a==='grid'){
    const cols=Math.max(1,Math.round(Math.sqrt(tops.length)));
    const sorted=tops.sort((p,q)=>(p.r.y-q.r.y)||(p.r.x-q.r.x));
    const colW=Math.max(...sorted.map(o=>o.r.w))+24, colY=Array(cols).fill(minY);
    sorted.forEach(o=>{ let c=0; colY.forEach((v,i)=>{ if(v<colY[c]) c=i; }); moveBy(o.id,minX+c*colW-o.r.x,colY[c]-o.r.y); colY[c]+=o.r.h+16; });
  }
  Object.keys(cards).forEach(id=>updateArrowsForCard(id));
  updateSelBox();
  const after=buildMembers();
  await persistMembers(after); await persistArrows();
  showUndo('Arranged '+ids.length+' items',async()=>{
    before.forEach(m=>placeMember(m,m.sx,m.sy));
    Object.keys(cards).forEach(id=>updateArrowsForCard(id));
    updateSelBox(); await persistMembers(before); await persistArrows();
  });
}

// keyboard: ⌘/Ctrl+A select all, V select tool, H hand tool, arrow keys nudge
document.addEventListener('keydown',e=>{
  if(e.target.tagName==='TEXTAREA'||e.target.tagName==='INPUT'||e.target.isContentEditable) return;
  const k=e.key.toLowerCase();
  if((e.metaKey||e.ctrlKey)&&k==='a'){ e.preventDefault(); setMulti([...Object.keys(cards),...Object.keys(frames)]); return; }
  if(e.metaKey||e.ctrlKey||e.altKey) return;
  if(k==='v'){ setTool('select'); }
  if(k==='h'){ setTool('hand'); }
  if(k.startsWith('arrow')&&(multi.size||selected)){
    e.preventDefault();
    const step=e.shiftKey?10:1, dx=k==='arrowleft'?-step:k==='arrowright'?step:0, dy=k==='arrowup'?-step:k==='arrowdown'?step:0;
    const ids=multi.size?[...multi]:[selected];
    const saved=new Set();
    ids.forEach(id=>{
      const inside=frames[id]?cardsInFrame(frames[id].data).map(c=>c.data.id):[];
      [id,...inside].forEach(i=>{ if(saved.has(i)) return; saved.add(i); const o=itemOf(i); if(o){ placeMember({id:i},(o.data.x||0)+dx,(o.data.y||0)+dy); if(cards[i]) updateArrowsForCard(i);} });
    });
    updateSelBox();
    clearTimeout(window.__nudge); window.__nudge=setTimeout(()=>{ saved.forEach(i=>cards[i]?persist(i):persistFrame(i)); },300);
  }
});
setTool('select');


// ══ Rich text in notes & text boxes: ⌘/Ctrl + B / I / U, no floating toolbar ════
(function(){
  const CMD={ b:'bold', i:'italic', u:'underline' };
  // Format straight from the keyboard inside any editable note/text box.
  world.addEventListener('keydown',e=>{
    if(!(e.metaKey||e.ctrlKey)||e.altKey||e.shiftKey) return;
    const cmd=CMD[(e.key||'').toLowerCase()]; if(!cmd) return;
    const el=e.target.closest&&e.target.closest('[data-rich]');
    if(!el||!el.isContentEditable) return;
    e.preventDefault();
    document.execCommand(cmd,false,null);
    el.dispatchEvent(new Event('input',{bubbles:true})); // persist the formatting
  });
  // Paste as plain text so notes stay clean.
  world.addEventListener('paste',e=>{
    const el=e.target.closest&&e.target.closest('[data-rich]'); if(!el) return;
    e.preventDefault();
    document.execCommand('insertText',false,(e.clipboardData||window.clipboardData).getData('text/plain'));
  });
})();

// ══ Export / import whole boards ══════════════════════════════════════════════
async function exportAllBoards(){
  const r=await send({type:'GET_DATA'}); if(!r||!r.ok){ notify('Could not read your boards'); return; }
  const out=[];
  for (const b of r.boards) {
    const a=await send({type:'GET_ARROWS',boardId:b.id});
    out.push({ name:b.name, items:(r.items||[]).filter(i=>i.boardId===b.id), arrows:(a&&a.arrows)||[] });
  }
  const data={ app:'shelf', format:3, exportedAt:new Date().toISOString(), boards:out };
  const blob=new Blob([JSON.stringify(data)],{type:'application/json'});
  const url=URL.createObjectURL(blob);
  const el=document.createElement('a'); el.href=url; el.download='shelf-all-boards-'+new Date().toISOString().slice(0,10)+'.json'; el.click();
  URL.revokeObjectURL(url);
  notify(`Exported ${out.length} board${out.length===1?'':'s'}`);
}
document.getElementById('bmExportAll').addEventListener('click',exportAllBoards);
document.getElementById('bmImport').addEventListener('click',()=>document.getElementById('importFile').click());
