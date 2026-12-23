// ── Storage ───────────────────────────────────────────────────────────────────
const get = (k) => new Promise(r => chrome.storage.local.get(k, r));
const set = (o) => new Promise((res, rej) => chrome.storage.local.set(o, () => {
  const e = chrome.runtime.lastError; e ? rej(new Error(e.message)) : res();
}));
// Serialise every read-modify-write so two quick saves can never overwrite each other
let _q = Promise.resolve();
const locked = (fn) => (...a) => { const r = _q.then(() => fn(...a)); _q = r.catch(() => {}); return r; };
async function getItems() { return (await get('items')).items || []; }
async function setItems(items) { await set({ items }); }

async function getActiveBoardId() {
  const d = await get(['activeBoardId','boards']);
  if (!d.activeBoardId) {
    const def = { id:'default', name:'My Board' };
    await set({ boards:[def], activeBoardId:'default' });
    return 'default';
  }
  return d.activeBoardId;
}

// ── Smart cascade placement ───────────────────────────────────────────────────
// Cards are placed in a grid: COLS columns of COL_W px, ROW_GAP between rows
const COL_W   = 320;   // card width + gap
const COL_GAP = 20;
const ROW_GAP = 24;
const START_X = 60;
const START_Y = 60;
const MAX_COLS = 5;

// Height estimates per type (before actual render)
const EST_H = {
  screenshot: 300, image: 280, link: 130, text: 140,
  sticky: 160, template: 240, highlights: 420, frame: 0
};

async function nextPosition(boardId, type) {
  const key = 'layout_' + boardId;
  const d = await get([key]);
  const layout = d[key] || { col:0, row:0, rowH:[] };

  const col = layout.col;
  const row = layout.row;
  const x   = START_X + col * (COL_W + COL_GAP);
  const h   = EST_H[type] || 160;

  // Track max height of each row so next row starts below tallest card
  if (!layout.rowH[row] || layout.rowH[row] < h) layout.rowH[row] = h;

  // Advance position
  layout.col++;
  if (layout.col >= MAX_COLS) {
    layout.col = 0;
    layout.row++;
  }

  // Compute y from sum of all previous row heights
  let y = START_Y;
  for (let r = 0; r < row; r++) y += (layout.rowH[r] || 160) + ROW_GAP;

  await set({ [key]: layout });
  return { x, y };
}

// ── Auto-tag ──────────────────────────────────────────────────────────────────
function autoTag(s) {
  s = (s||'').toLowerCase();
  const t = [];
  if (/hotel|resort|villa|booking|airbnb/.test(s))  t.push('hotel');
  if (/beach|island|ocean|bay|snorkel/.test(s))     t.push('beach');
  if (/food|restaurant|cafe|eat|dine/.test(s))      t.push('food');
  if (/flight|airline|travel|trip/.test(s))          t.push('travel');
  if (/instagram|twitter|tiktok|social/.test(s))    t.push('social');
  if (/youtube|youtu\.be/.test(s))                   t.push('video');
  if (/blog|guide|review|article/.test(s))           t.push('blog');
  if (/stock|invest|finance|crypto|market/.test(s)) t.push('finance');
  if (/learn|course|tutorial|study/.test(s))         t.push('learning');
  if (/startup|business|product|saas/.test(s))       t.push('business');
  if (/github|api|code|developer|tech/.test(s))      t.push('tech');
  return t.length ? t : ['saved'];
}

// ── Add item ──────────────────────────────────────────────────────────────────
async function _addItem(partial) {
  const boardId = partial.boardId || await getActiveBoardId();
  const items   = await getItems();

  // Use provided x/y (e.g. from template), else compute smart position
  let pos = { x: partial.x, y: partial.y };
  let auto = false;
  if (pos.x === undefined || pos.y === undefined) {
    auto = true;
    pos = await nextPosition(boardId, partial.type || 'text');
  }

  const item = {
    id: 'i' + Date.now() + Math.random().toString(36).slice(2,5),
    boardId,
    createdAt: Date.now(),
    w: COL_W - COL_GAP,
    zIndex: items.length + 1,
    note: '',
    tags: [],
    ...partial,
    x: pos.x,
    y: pos.y,
    auto
  };
  items.unshift(item);
  await setItems(items);
  pingBoard();
  return item;
}

// ── Ping board tab ────────────────────────────────────────────────────────────
function pingBoard() {
  const url = chrome.runtime.getURL('board/board.html');
  chrome.tabs.query({ url }, tabs => {
    tabs.forEach(tab => chrome.tabs.sendMessage(tab.id,{type:'RELOAD'}).catch(()=>{}));
  });
}

// ── Screenshot ────────────────────────────────────────────────────────────────
async function doScreenshot(tabId, windowId) {
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId,{format:'png'});
    const tab     = await chrome.tabs.get(tabId);
    await addItem({ type:'screenshot', imageData:dataUrl, title:tab.title||'Screenshot', sourceUrl:tab.url, sourceTitle:tab.title, source:'screenshot', tags:autoTag(tab.title+' '+tab.url), w:300 });
    badge(tabId,'✓');
  } catch(e) { console.error('[Shelf] screenshot:',e.message); toast(tabId,'Shelf could not save the screenshot on this page'); }
}

// ── Region screenshot ─────────────────────────────────────────────────────────
async function doRegionScreenshot(tabId) {
  try {
    await chrome.scripting.executeScript({
      target:{tabId},
      func:() => {
        if (document.getElementById('__shelf_region__')) return;
        const ov = document.createElement('div');
        ov.id = '__shelf_region__';
        ov.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,.35)';
        const inst = document.createElement('div');
        inst.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:#111;color:#fff;padding:10px 18px;border-radius:10px;font-family:-apple-system,sans-serif;font-size:13px;pointer-events:none;z-index:2147483648';
        inst.textContent = 'Drag to select area — ESC to cancel';
        ov.appendChild(inst);
        let startX,startY,box;
        ov.addEventListener('mousedown',e=>{
          startX=e.clientX; startY=e.clientY; inst.remove();
          box=document.createElement('div');
          box.style.cssText='position:fixed;border:2px solid #111;background:rgba(0,0,0,.06);pointer-events:none;z-index:2147483648';
          ov.appendChild(box);
        });
        ov.addEventListener('mousemove',e=>{
          if(!box||startX===undefined) return;
          const x=Math.min(e.clientX,startX),y=Math.min(e.clientY,startY);
          box.style.left=x+'px'; box.style.top=y+'px';
          box.style.width=Math.abs(e.clientX-startX)+'px';
          box.style.height=Math.abs(e.clientY-startY)+'px';
        });
        ov.addEventListener('mouseup',e=>{
          const x1=Math.min(e.clientX,startX),y1=Math.min(e.clientY,startY);
          const w=Math.abs(e.clientX-startX),h=Math.abs(e.clientY-startY);
          ov.remove();
          if(w<10||h<10) return;
          chrome.runtime.sendMessage({type:'REGION_SELECTED',region:{x:x1,y:y1,w,h,dpr:window.devicePixelRatio||1}});
        });
        document.addEventListener('keydown',function esc(e){ if(e.key==='Escape'){ov.remove();document.removeEventListener('keydown',esc);} });
        document.body.appendChild(ov);
      }
    });
  } catch(e) { console.error('[Shelf] region overlay:',e.message); }
}

async function captureRegion(tabId, windowId, region) {
  try {
    const full = await chrome.tabs.captureVisibleTab(windowId,{format:'png'});
    const tab  = await chrome.tabs.get(tabId);
    const res  = await chrome.scripting.executeScript({
      target:{tabId},
      func:(full,region)=>new Promise(resolve=>{
        const img=new Image(); img.onload=()=>{
          const dpr=region.dpr||1;
          const c=document.createElement('canvas');
          c.width=Math.round(region.w*dpr); c.height=Math.round(region.h*dpr);
          c.getContext('2d').drawImage(img,region.x*dpr,region.y*dpr,region.w*dpr,region.h*dpr,0,0,c.width,c.height);
          resolve(c.toDataURL('image/png'));
        }; img.src=full;
      }),
      args:[full,region]
    });
    const cropped=res[0]?.result; if(!cropped) return;
    await addItem({ type:'screenshot', imageData:cropped, title:'Region — '+(tab.title||''), sourceUrl:tab.url, sourceTitle:tab.title, source:'screenshot', tags:autoTag(tab.title+' '+tab.url), w:Math.min(360,Math.max(200,Math.round(region.w/2))) });
    badge(tabId,'✓');
    chrome.tabs.sendMessage(tabId,{type:'RESTORE_WIDGET'}).catch(()=>{});
  } catch(e) { console.error('[Shelf] captureRegion:',e.message); }
}

// ── Clip ──────────────────────────────────────────────────────────────────────
async function doClip(tabId) {
  try {
    const [r] = await chrome.scripting.executeScript({
      target:{tabId},
      func:()=>({text:window.getSelection()?.toString()||'',url:location.href,title:document.title})
    });
    const {text,url,title}=r?.result||{};
    if (!text?.trim()) { toast(tabId,'Select some text first, then press ⌘⇧X'); return; }
    await addItem({ type:'text', text, title:text.slice(0,70)+(text.length>70?'…':''), sourceUrl:url, sourceTitle:title, source:'clip', tags:autoTag(title+' '+url) });
    badge(tabId,'✓');
    toast(tabId,'✓ Saved to Shelf');
  } catch(e) { console.error('[Shelf] clip:',e.message); }
}

// ── Open board ────────────────────────────────────────────────────────────────
// Some Chromium browsers (Dia, Arc) keep extra hidden windows for their own UI.
// A bare tabs.create() from the service worker can land the board in one of those,
// so the user sees nothing. Always target the last focused *normal* window, and
// fall back to opening a brand-new normal window.
async function targetWindow() {
  try {
    const w = await chrome.windows.getLastFocused({ windowTypes:['normal'] });
    if (w && w.id !== undefined && w.type === 'normal') return w;
  } catch(e) {}
  try {
    const ws = await chrome.windows.getAll({ windowTypes:['normal'] });
    return ws.find(w=>w.focused) || ws.find(w=>w.state!=='minimized') || ws[0] || null;
  } catch(e) { return null; }
}

async function openBoard() {
  const url = chrome.runtime.getURL('board/board.html');
  const win = await targetWindow();
  try {
    const [cur] = await chrome.tabs.query(win ? { active:true, windowId:win.id } : { active:true, lastFocusedWindow:true });
    if (cur && !(cur.url||'').startsWith(url)) rememberTab(cur);
  } catch(e) {}
  // reuse an already-open board tab, but only one that lives in a normal (visible) window
  let existing = null;
  try {
    const all = await chrome.tabs.query({ windowType:'normal' });
    existing = all.find(t => (t.url||t.pendingUrl||'').startsWith(url));
  } catch(e) {}
  if (existing) {
    try {
      await chrome.tabs.update(existing.id, { active:true });
      await chrome.windows.update(existing.windowId, { focused:true });
      return { ok:true, reused:true };
    } catch(e) { /* tab vanished — fall through and open a fresh one */ }
  }
  if (win) {
    try {
      await chrome.tabs.create({ url, windowId:win.id, active:true });
      try { await chrome.windows.update(win.id, { focused:true }); } catch(e) {}
      return { ok:true };
    } catch(e) { console.warn('[Shelf] open board in window failed:', e.message); }
  }
  await chrome.windows.create({ url, type:'normal', focused:true });
  return { ok:true, newWindow:true };
}

// ── Toggle floating widget ────────────────────────────────────────────────────
// One on/off switch for every tab. Stored here, so it also works from pages without a content script;
// open tabs follow through storage.onChanged, and the current tab opens the panel when switched on.
async function toggleWidget(tabId) {
  const d = await get('widgetHidden');
  const on = !!d.widgetHidden;
  await set({ widgetHidden: !on });
  try {
    await chrome.tabs.sendMessage(tabId, { type:'SET_WIDGET', on });
  } catch(e) {
    // No live content script (tab was open before Shelf was installed or reloaded): inject it and retry
    try {
      await chrome.scripting.executeScript({ target:{ tabId }, files:['content/guard.js','content/cs.js'] });
      await chrome.tabs.sendMessage(tabId, { type:'SET_WIDGET', on });
    } catch(e2) { console.warn('[Shelf] widget not available on this page:', e2.message); }
  }
  return on;
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function badge(tabId,text) {
  chrome.action.setBadgeText({text,tabId});
  chrome.action.setBadgeBackgroundColor({color:'#111',tabId});
  setTimeout(()=>chrome.action.setBadgeText({text:'',tabId}),2000);
}
function toast(tabId,msg) {
  chrome.scripting.executeScript({
    target:{tabId},
    func:(m)=>{
      const d=document.createElement('div');
      d.textContent=m;
      d.style.cssText='position:fixed;bottom:20px;right:20px;background:#111;color:#fff;font-family:-apple-system,sans-serif;font-size:13px;padding:10px 18px;border-radius:10px;z-index:2147483647;pointer-events:none;opacity:1;transition:opacity .3s';
      document.body.appendChild(d);
      setTimeout(()=>{d.style.opacity='0';setTimeout(()=>d.remove(),300);},2200);
    },
    args:[msg]
  }).catch(()=>{});
}

// ── Remember the last real web page (for "Back to page" on the board) ─────────
function rememberTab(tab) {
  if (tab && tab.id && /^https?:/.test(tab.url||'')) {
    set({ lastWebTab:{ id:tab.id, windowId:tab.windowId, url:tab.url, title:tab.title||'' } });
  }
}
chrome.tabs.onActivated.addListener(async ({tabId}) => {
  try { rememberTab(await chrome.tabs.get(tabId)); } catch(e) {}
});
chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if (info.status==='complete' && tab.active) rememberTab(tab);
});
async function goBackToPage() {
  const t = (await get('lastWebTab')).lastWebTab;
  if (!t) return { ok:false };
  try {
    const tab = await chrome.tabs.get(t.id);
    await chrome.tabs.update(t.id, { active:true });
    await chrome.windows.update(tab.windowId, { focused:true });
  } catch(e) {
    await chrome.tabs.create({ url:t.url });
  }
  return { ok:true };
}

// ── Highlights ────────────────────────────────────────────────────────────────
// Every highlight is its own card (editable / movable / deletable). Cards from one
// page visit are stacked inside an auto-created section (frame) titled with the site + time.
const HL_FRAME_W=320, HL_CARD_W=280, HL_PAD=20, HL_TOP=44, HL_GAP=12;
function hlEstH(t) { return 64 + Math.ceil((t||'').length/32)*21; }
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./,''); } catch(e) { return u||''; } }
function hlStamp(ts) { return new Date(ts).toLocaleString([], {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}); }

function layoutHighlights(items, boardId, meta, entries, basePos) {
  let frame = items.find(i=>i.type==='frame' && i.boardId===boardId && i.sessionId===meta.sessionId);
  if (!frame) {
    frame = { id:'f'+Date.now()+Math.random().toString(36).slice(2,5), type:'frame', boardId, sessionId:meta.sessionId,
      auto:true, title:'🖍 '+hostOf(meta.url)+' · '+hlStamp(meta.startedAt), x:basePos.x, y:basePos.y, w:HL_FRAME_W, h:260, zIndex:0, createdAt:meta.startedAt };
    items.unshift(frame);
  }
  const inFrame = items.filter(i=>i.type==='highlight' && i.boardId===boardId && i.sessionId===meta.sessionId &&
    (i.x||0)>=frame.x-10 && (i.x||0)<=frame.x+(frame.w||HL_FRAME_W) && (i.y||0)>=frame.y && (i.y||0)<=frame.y+(frame.h||260)+400);
  let cursor = inFrame.length ? Math.max(...inFrame.map(i=>(i.y||0)+hlEstH(i.text)))+HL_GAP : frame.y+HL_TOP;
  let z = items.length;
  entries.forEach(h => {
    items.unshift({ id:'i'+Date.now()+Math.random().toString(36).slice(2,6), boardId, createdAt:h.ts, type:'highlight', source:'highlight',
      title:(h.text||'').slice(0,70), note:'', tags:[], hlId:h.id, hlText:h.text, text:h.text, style:h.style||'highlighter', color:h.color,
      bgColor:'#FFFDF0', sourceUrl:meta.url, sourceTitle:meta.title, sessionId:meta.sessionId,
      auto:true, x:frame.x+HL_PAD, y:cursor, w:HL_CARD_W, zIndex:++z });
    cursor += hlEstH(h.text)+HL_GAP;
  });
  frame.h = Math.max(260, cursor-frame.y+HL_PAD-HL_GAP);
}

async function _addHighlight(hl) {
  const boardId = hl.boardId || await getActiveBoardId();
  const items = await getItems();
  const hasFrame = items.some(i=>i.type==='frame' && i.boardId===boardId && i.sessionId===hl.sessionId);
  const basePos = hasFrame ? {x:0,y:0} : await nextPosition(boardId,'highlights');
  layoutHighlights(items, boardId, { sessionId:hl.sessionId, url:hl.url, title:hl.title, startedAt:hl.ts },
    [{ id:hl.id, text:hl.text, style:hl.style, color:hl.color, ts:hl.ts }], basePos);
  await setItems(items);
  pingBoard();
  const d = await get('boards');
  const b = (d.boards||[]).find(b=>b.id===boardId);
  return { ok:true, board:b?b.name:'My Board' };
}
async function _deleteHighlight(id) {
  const items = await getItems();
  await setItems(items.filter(i=>i.hlId!==id));
  pingBoard();
  return { ok:true };
}
async function getHighlightsFor(url) {
  const items = await getItems();
  return { ok:true, hls:items.filter(i=>i.type==='highlight' && i.sourceUrl===url)
    .map(i=>({ id:i.hlId, text:i.hlText||i.text, style:i.style, color:i.color })) };
}
// v8.3 stored a whole page's highlights in ONE card; split those into a section + individual cards.
async function _migrateHighlights() {
  let items = await getItems();
  const old = items.filter(i=>i.type==='highlights');
  if (!old.length) return;
  items = items.filter(i=>i.type!=='highlights');
  old.forEach(o => layoutHighlights(items, o.boardId||'default',
    { sessionId:o.sessionId||('m'+o.id), url:o.sourceUrl, title:o.sourceTitle, startedAt:o.startedAt||o.createdAt||Date.now() },
    o.hls||[], { x:o.x||60, y:o.y||60 }));
  await setItems(items);
}

// ── Commands ──────────────────────────────────────────────────────────────────
chrome.commands.onCommand.addListener(async (cmd) => {
  const [tab] = await new Promise(r=>chrome.tabs.query({active:true,currentWindow:true},r));
  if (!tab) return;
  if (cmd==='screenshot')     await doScreenshot(tab.id,tab.windowId);
  if (cmd==='clip')           await doClip(tab.id);
  if (cmd==='board')          await openBoard();
  if (cmd==='toggle-widget')  await toggleWidget(tab.id);
  if (cmd==='highlight')      chrome.tabs.sendMessage(tab.id,{type:'HIGHLIGHT_SELECTION'}).catch(()=>{});
});

// ── Context menus ─────────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(()=>{
  chrome.contextMenus.removeAll(()=>{
  chrome.contextMenus.create({id:'hl',    title:'🖍 Highlight to Shelf',              contexts:['selection']});
  chrome.contextMenus.create({id:'ss',    title:'📸 Screenshot to Shelf',          contexts:['page']});
  chrome.contextMenus.create({id:'region',title:'✂️ Region screenshot to Shelf',   contexts:['page']});
  chrome.contextMenus.create({id:'sel',   title:'📝 Save selection to Shelf',      contexts:['selection']});
  chrome.contextMenus.create({id:'img',   title:'🖼️ Save image to Shelf',          contexts:['image']});
  chrome.contextMenus.create({id:'lnk',   title:'🔗 Save link to Shelf',           contexts:['link']});
  });
});

chrome.contextMenus.onClicked.addListener(async(info,tab)=>{
  if (info.menuItemId==='hl')     return chrome.tabs.sendMessage(tab.id,{type:'HIGHLIGHT_SELECTION'}).catch(()=>{});
  if (info.menuItemId==='ss')     return doScreenshot(tab.id,tab.windowId);
  if (info.menuItemId==='region') return doRegionScreenshot(tab.id);
  if (info.menuItemId==='sel') {
    const t=info.selectionText||'';
    await addItem({type:'text',text:t,title:t.slice(0,70),sourceUrl:tab.url,sourceTitle:tab.title,source:'selection',tags:autoTag(tab.title)});
    badge(tab.id,'✓');
  }
  if (info.menuItemId==='img') {
    await addItem({type:'image',imageUrl:info.srcUrl,title:tab.title,sourceUrl:tab.url,sourceTitle:tab.title,source:'context-menu',tags:autoTag(tab.title+' '+tab.url),w:300});
    badge(tab.id,'✓');
  }
  if (info.menuItemId==='lnk') {
    await addItem({type:'link',url:info.linkUrl,title:info.linkText||info.linkUrl,sourceUrl:tab.url,sourceTitle:tab.title,source:'context-menu',tags:autoTag(info.linkUrl)});
    badge(tab.id,'✓');
  }
});

// ── Message router ────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if (sender && sender.id && sender.id!==chrome.runtime.id) return;   // extension-internal messages only
  if (msg.type==='REGION_SELECTED') {
    const tabId=sender.tab?.id, windowId=sender.tab?.windowId;
    if (tabId) captureRegion(tabId,windowId,msg.region);
    return;
  }
  handle(msg,sender).then(reply).catch(e=>reply({ok:false,error:e.message}));
  return true;
});

async function handle(msg, sender) {
  const{type}=msg;
  if (type==='SCREENSHOT') {
    const [tab]=await new Promise(r=>chrome.tabs.query({active:true,currentWindow:true},r));
    if (!tab) return{ok:false};
    await doScreenshot(tab.id,tab.windowId); return{ok:true};
  }
  if (type==='REGION_SS') {
    const [tab]=await new Promise(r=>chrome.tabs.query({active:true,currentWindow:true},r));
    if (!tab) return{ok:false};
    await doRegionScreenshot(tab.id); return{ok:true};
  }
  if (type==='CLIP') {
    const [tab]=await new Promise(r=>chrome.tabs.query({active:true,currentWindow:true},r));
    if (!tab) return{ok:false};
    await doClip(tab.id); return{ok:true};
  }
  if (type==='OPEN_BOARD')   { await openBoard(); return{ok:true}; }
  if (type==='GO_BACK')      return goBackToPage();
  if (type==='GET_LAST_TAB') { const d=await get('lastWebTab'); return{ok:true,tab:d.lastWebTab||null}; }
  if (type==='HIGHLIGHT_ADD')    return addHighlight(msg.hl);
  if (type==='HIGHLIGHT_DELETE') return deleteHighlight(msg.id);
  if (type==='HIGHLIGHT_GET')    return getHighlightsFor(msg.url);
  if (type==='TOGGLE_WIDGET_CMD') {
    const [tab]=await new Promise(r=>chrome.tabs.query({active:true,currentWindow:true},r));
    if (!tab) return{ok:false};
    return{ok:true,on:await toggleWidget(tab.id)};
  }
  if (type==='SAVE_ITEM')    { const item=await addItem(msg.item||{}); return{ok:true,item}; }
  if (type==='GET_DATA') {
    await migrateHighlights();
    await getActiveBoardId();
    const d=await get(['items','boards','activeBoardId']);
    return{ok:true,items:d.items||[],boards:d.boards||[{id:'default',name:'My Board'}],activeBoardId:d.activeBoardId||'default'};
  }
  if (type==='UPDATE_ITEM') {
    await locked(async()=>{ const items=await getItems(); await setItems(items.map(i=>i.id===msg.id?{...i,...msg.patch}:i)); })();
    return{ok:true};
  }
  if (type==='DELETE_ITEM') {
    await locked(async()=>{ const items=await getItems(); await setItems(items.filter(i=>i.id!==msg.id)); })();
    return{ok:true};
  }
  if (type==='GET_TAB') {
    const [tab]=await new Promise(r=>chrome.tabs.query({active:true,currentWindow:true},r));
    return{ok:true,tab:tab?{url:tab.url,title:tab.title,id:tab.id,windowId:tab.windowId}:null};
  }
  if (type==='CREATE_BOARD') {
    const name=String(msg.name||'New Board').trim().slice(0,40)||'New Board';
    const board={id:'b'+Date.now(),name};
    await locked(async()=>{ const d=await get(['boards']); const boards=d.boards||[]; boards.push(board); await set({boards,activeBoardId:board.id}); })();
    return{ok:true,board};
  }
  if (type==='DELETE_BOARD') {
    let out=null;
    await locked(async()=>{
      const d=await get(['boards','items','arrows','activeBoardId']);
      const boards=d.boards||[]; const id=msg.id;
      const board=boards.find(b=>b.id===id);
      if (!board || boards.length<=1) return;                         // never delete the last board
      const items=d.items||[]; const all=d.arrows||{};
      const payload={ board, index:boards.indexOf(board), items:items.filter(i=>i.boardId===id), arrows:all[id]||[], wasActive:d.activeBoardId===id };
      delete all[id];
      const rest=boards.filter(b=>b.id!==id);
      const upd={ boards:rest, items:items.filter(i=>i.boardId!==id), arrows:all };
      if (payload.wasActive) upd.activeBoardId=rest[0].id;
      await set(upd);
      await new Promise(r=>chrome.storage.local.remove('layout_'+id,r));
      out={...payload, activeBoardId:upd.activeBoardId||d.activeBoardId};
    })();
    return out?{ok:true,...out}:{ok:false,error:'Cannot delete the only board'};
  }
  if (type==='RESTORE_BOARD') {
    const p=msg.payload; if(!p||!p.board) return {ok:false};
    await locked(async()=>{
      const d=await get(['boards','items','arrows']);
      const boards=d.boards||[]; if(!boards.some(b=>b.id===p.board.id)) boards.splice(Math.min(p.index,boards.length),0,p.board);
      const items=[...(p.items||[]),...(d.items||[])];
      const all=d.arrows||{}; all[p.board.id]=p.arrows||[];
      const upd={boards,items,arrows:all}; if(p.wasActive) upd.activeBoardId=p.board.id;
      await set(upd);
    })();
    return {ok:true};
  }
  if (type==='SET_BOARD')    { await set({activeBoardId:msg.id}); return{ok:true}; }
  if (type==='GET_ARROWS')   { const d=await get('arrows'); const all=d.arrows||{}; return{ok:true,arrows:all[msg.boardId]||[]}; }
  if (type==='SAVE_ARROWS')  { await locked(async()=>{ const d=await get('arrows'); const all=d.arrows||{}; all[msg.boardId]=msg.arrows; await set({arrows:all}); })(); return{ok:true}; }
  if (type==='GET_WIDGET_STATE') {
    const d=await get(['widgetState','widgetHidden']);
    return{ok:true,hidden:!!d.widgetHidden,state:d.widgetState||{x:20,y:120,w:300,h:420}};
  }
  if (type==='SET_WIDGET_STATE') {
    await set({widgetState:msg.state});
    return{ok:true};
  }
  if (type==='SET_LAYOUT_BELOW') {
    const boardId=await getActiveBoardId();
    const h=Math.max(0,(msg.y||START_Y)-START_Y-ROW_GAP);
    await set({['layout_'+boardId]:{col:0,row:1,rowH:[h]}});
    return{ok:true};
  }
  if (type==='RESET_LAYOUT') {
    const boardId=await getActiveBoardId();
    const key='layout_'+boardId;
    await set({[key]:{col:0,row:0,rowH:[]}});
    return{ok:true};
  }
  return{ok:false,error:'unknown: '+type};
}

const addItem = locked(_addItem);

const addHighlight = locked(_addHighlight);

const deleteHighlight = locked(_deleteHighlight);

const migrateHighlights = locked(_migrateHighlights);
