function $(id){return document.getElementById(id);}
function send(p){return new Promise(res=>{try{chrome.runtime.sendMessage(p,r=>{if(chrome.runtime.lastError){res({ok:false});return;}res(r||{ok:false});});}catch(e){res({ok:false});}});}
function ago(ts){const m=Math.floor((Date.now()-ts)/60000);if(m<1)return'just now';if(m<60)return m+'m ago';const h=Math.floor(m/60);if(h<24)return h+'h ago';return Math.floor(h/24)+'d ago';}
function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function autoTag(text){
  const s=(text||'').toLowerCase(),t=[];
  if(/hotel|resort|villa|booking|airbnb/.test(s))t.push('hotel');
  if(/beach|island|ocean|bay/.test(s))t.push('beach');
  if(/food|restaurant|cafe|eat/.test(s))t.push('food');
  if(/flight|airline|travel|trip/.test(s))t.push('travel');
  if(/instagram|twitter|tiktok|social/.test(s))t.push('social');
  if(/youtube|youtu\.be/.test(s))t.push('video');
  if(/stock|invest|finance|crypto/.test(s))t.push('finance');
  if(/learn|course|tutorial|study/.test(s))t.push('learning');
  if(/startup|business|product|saas/.test(s))t.push('business');
  if(/github|api|code|developer|tech/.test(s))t.push('tech');
  return t;
}
let state={items:[],boards:[],activeBoardId:null,imgs:[]};

async function init(){
  const r=await send({type:'GET_DATA'});
  if(!r||!r.ok){$('recent').innerHTML='<div style="font-size:11px;color:#e24b4a">Could not connect. Reload.</div>';return;}
  state.items=r.items||[];state.boards=r.boards||[];state.activeBoardId=r.activeBoardId;
  const b=state.boards.find(b=>b.id===state.activeBoardId)||state.boards[0];
  if(b)$('bname').textContent=b.name;
  renderRecent();renderBoardList();
}

function renderRecent(){
  const items=state.items.filter(i=>i.type!=='frame'&&i.type!=='highlights'&&(!state.activeBoardId||i.boardId===state.activeBoardId)).slice(0,4);
  $('recent').innerHTML=items.length?items.map(i=>`<div class="ri"><div class="ri-top"><span class="ri-t t-${esc(i.type)}">${esc(i.type)}</span><span class="ri-time">${ago(i.createdAt)}</span></div><div class="ri-title">${esc(i.title||i.text?.slice(0,60)||'untitled')}</div></div>`).join(''):'<div style="font-size:12px;color:#bbb;font-style:italic">Nothing saved yet</div>';
}

function renderBoardList(){
  $('blist').innerHTML=state.boards.map(b=>`<div class="brow${b.id===state.activeBoardId?' on':''}" data-id="${esc(b.id)}">📌 ${esc(b.name)}</div>`).join('');
  $('blist').querySelectorAll('.brow').forEach(el=>{
    el.addEventListener('click',async()=>{
      await send({type:'SET_BOARD',id:el.dataset.id});
      state.activeBoardId=el.dataset.id;
      const b=state.boards.find(b=>b.id===el.dataset.id);
      $('bname').textContent=b?b.name:'Board';
      $('modal').classList.remove('on');renderRecent();renderBoardList();
    });
  });
}

function updateChips(text){const tags=autoTag(text);$('chips').innerHTML=tags.map(t=>`<span class="chip">${t}</span>`).join('');return tags;}
$('txt').addEventListener('input',function(){updateChips(this.value);});

function renderImgRow(){
  $('imgrow').innerHTML=state.imgs.map((img,i)=>`<div class="thumb" data-i="${i}"><img src="${img.data}" alt=""></div>`).join('')+`<label class="addimg" for="filepick" title="Add image">+</label>`;
  $('imgrow').querySelectorAll('.thumb').forEach(el=>el.addEventListener('click',()=>{state.imgs.splice(parseInt(el.dataset.i),1);renderImgRow();}));
}
renderImgRow();
$('filepick').addEventListener('change',async e=>{for(const f of e.target.files){const data=await fileToB64(f);state.imgs.push({data,name:f.name});}e.target.value='';renderImgRow();});
document.addEventListener('paste',async e=>{for(const item of(e.clipboardData?.items||[])){if(item.type.startsWith('image/')){const data=await fileToB64(item.getAsFile());state.imgs.push({data,name:'pasted.png'});renderImgRow();}}});
function fileToB64(file){return new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(r.result);r.onerror=rej;r.readAsDataURL(file);});}

$('savebtn').addEventListener('click',async()=>{
  const text=$('txt').value.trim();
  if(!text&&!state.imgs.length)return;
  const btn=$('savebtn');btn.disabled=true;btn.textContent='…';
  const tags=updateChips(text);
  if(state.imgs.length){
    for(const img of state.imgs)await send({type:'SAVE_ITEM',item:{type:'image',imageData:img.data,title:text.slice(0,70)||'Image',note:text,source:'paste',tags,boardId:state.activeBoardId,w:300}});
    state.imgs=[];renderImgRow();
  }else{
    const urlMatch=text.match(/https?:\/\/[^\s]+/);
    if(urlMatch)await send({type:'SAVE_ITEM',item:{type:'link',url:urlMatch[0],title:text.slice(0,70),source:'widget',tags,boardId:state.activeBoardId}});
    else await send({type:'SAVE_ITEM',item:{type:'text',text,title:text.slice(0,70),source:'widget',tags,boardId:state.activeBoardId}});
  }
  $('txt').value='';$('chips').innerHTML='';
  btn.disabled=false;btn.textContent='Saved ✓';setTimeout(()=>btn.textContent='Save',1500);
  init();
});

$('ssbtn').addEventListener('click',()=>{window.close();setTimeout(()=>send({type:'SCREENSHOT'}),250);});
$('regionbtn').addEventListener('click',()=>{window.close();setTimeout(()=>send({type:'REGION_SS'}),200);});
$('clipbtn').addEventListener('click',()=>{window.close();setTimeout(()=>send({type:'CLIP'}),150);});
$('pagebtn').addEventListener('click',async()=>{
  const r=await send({type:'GET_TAB'});if(!r.ok||!r.tab)return;
  const{url,title}=r.tab;
  await send({type:'SAVE_ITEM',item:{type:'link',url,title,sourceUrl:url,sourceTitle:title,source:'page',tags:autoTag(url+' '+title),boardId:state.activeBoardId}});
  const btn=$('pagebtn');btn.classList.add('ok');btn.innerHTML=btn.innerHTML.replace('Save page','Saved ✓');
  setTimeout(()=>{btn.classList.remove('ok');btn.innerHTML=btn.innerHTML.replace('Saved ✓','Save page');},1500);init();
});
chrome.storage.local.get('widgetHidden',d=>$('widgetbtn').setAttribute('aria-checked',String(!d.widgetHidden)));
$('widgetbtn').addEventListener('click',async()=>{await send({type:'TOGGLE_WIDGET_CMD'});window.close();});
$('boardbtn').addEventListener('click',async()=>{const r=await send({type:'OPEN_BOARD'});if(!r||!r.ok){try{await chrome.tabs.create({url:chrome.runtime.getURL('board/board.html')});}catch(e){}}window.close();});
$('bchip').addEventListener('click',()=>$('modal').classList.toggle('on'));
$('mclose').addEventListener('click',()=>$('modal').classList.remove('on'));
$('bcreate').addEventListener('click',async()=>{
  const name=$('bnameinput').value.trim();if(!name)return;
  const r=await send({type:'CREATE_BOARD',name});if(!r.ok)return;
  state.boards.push(r.board);state.activeBoardId=r.board.id;
  $('bname').textContent=r.board.name;$('bnameinput').value='';
  $('modal').classList.remove('on');renderBoardList();renderRecent();
});

init();
