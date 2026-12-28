
'use strict';
const $ = id => document.getElementById(id);
const icons = {
  send:'M12 20V4m-7 7 7-7 7 7',
  server:'M3 3h18v7H3zM3 14h18v7H3zM7 6.5h1M7 17.5h1',
  queue:'M9 5h12M9 12h12M9 19h12M3 4l1 1 2-2M3 11l1 1 2-2M4 18h1',
  out:'M12 15V3m-5 5 5-5 5 5M4 13v7h16v-7',
  text:'M5 3h10l4 4v14H5zM14 3v6h5M9 12h6M9 16h5',
  box:'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10M8 4.5l9 5',
  film:'M3 4h18v16H3zM3 8h18M3 16h18M8 4v4m8-4v4M8 16v4m8-4v4',
  cut:'M8 8 21 20M8 16 21 4M9 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  tune:'M3 6h4m4 0h10M3 17h10m4 0h4M7 4h4v4H7zM13 15h4v4h-4z',
  stack:'M12 3 2 8l10 5 10-5zM3 12l9 5 9-5M3 16l9 5 9-5',
  compare:'M9 5H3v14h6M15 5h6v14h-6M12 2v20',
  play:'M6 4 19 12 6 20z',pause:'M6 4h4v16H6zM14 4h4v16h-4z',
  prev:'M5 5v14M19 5 8 12l11 7z',next:'M19 5v14M5 5l11 7-11 7z',
  subs:'M2 5h20v14H2zM10 10H7v4h3M17 10h-3v4h3',
  expand:'M4 10V4h6M14 4h6v6M20 14v6h-6M10 20H4v-6',
  close:'M5 5l14 14M19 5 5 19',ok:'M4 12l5 5L20 6',
  video:'M3 5h13v14H3zM16 10l6-4v12l-6-4',
  image:'M3 4h18v16H3zM3 17l5-5 3 3 5-6 5 6M8 8h.2',
  right:'M9 6l6 6-6 6',up:'M6 14l6-6 6 6',down:'M6 10l6 6 6-6',
  spark:'M10 4c0 6-2 8-8 9 6 1 8 3 8 9 1-6 3-8 9-9-6-1-8-3-9-9M19 2v6m-3-3h6',
  chat:'M4 4h16v13H9l-5 4zM8 9h8M8 13h5'
};
const svg = key => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="${['play','pause'].includes(key)?'currentColor':'none'}" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[key]}"/></svg>`;
const icon = key => `<i>${svg(key)}</i>`;
document.querySelectorAll('[data-icon]').forEach(el=>el.innerHTML=svg(el.dataset.icon));
const safe = str => String(str).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad=n=>String(n).padStart(2,'0');
const tc=t=>'00:'+pad(Math.floor(t));
const frameName=(id,v)=>`frames/${id}-${v}.webp`;
const src=frameName;
const thumb=(id,v=0)=>`<img src="${src(id,v)}" alt="">`;
const btn=(action,text,arg='',cls='',disabled=false)=>`<button class="${cls}" data-action="${action}" data-arg="${arg}" ${disabled?'disabled':''}>${text}</button>`;
const option=(id,name,cur)=>`<option value="${id}" ${String(id)===String(cur)?'selected':''}>${safe(name)}</option>`;
const models=[
  {name:'Seedance',provider:'火山方舟',type:'video',rate:3},
  {name:'Grok Imagine Video',provider:'xAI',type:'video',rate:4},
  {name:'万相',provider:'阿里云百炼',type:'video',rate:2},
  {name:'Gemini Image',provider:'Google',type:'image',rate:2},
  {name:'团队图像工作流',provider:'本地 ComfyUI',type:'image',rate:1,local:true},
  {name:'DeepSeek',provider:'DeepSeek',type:'text'},
  {name:'团队写作模型',provider:'内网推理服务',type:'text',local:true},
  {name:'Seedream',provider:'火山方舟',type:'image',rate:2}
].map((m,id)=>({...m,id,on:id!==2}));
const shots=[
 ['雾中海岬','远景','缓慢横移','那座灯塔，已经熄灭七年了。','薄雾掠过山脊，远处的灯塔隐在松林后。海鸟从右向左掠过，镜头缓慢横移。'],
 ['穿过松林','中景','跟拍','今天，我又走上了那条路。','跟随穿橙色风衣的阿遥穿过林间，保留左肩的背包带。镜头稳定，林间漏出斑驳的余晖。'],
 ['崖边停步','全景','缓慢推进','如果你听见了，就亮一次灯。','阿遥停在崖边，橙色围巾向左飘起。镜头缓慢向前推进，越过肩头，对岸的灯塔仍然熄灭，几只鸟飞过落日。'],
 ['塔灯初亮','近景','固定机位','风停了。','固定机位，灯室先泛出一线微光，随后一道暖黄色光束穿过雾气，灯塔红白条纹保持清晰。'],
 ['跨越吊桥','远景','平行跟拍','我以为自己看错了。','阿遥跑上吊桥，木板轻轻起伏。沿人物运动方向平移，保持灯塔在画面右侧，桥索不要变形。'],
 ['暮色回信','大全景','拉远','然后，它又亮了一次。','傍晚天色渐暗，灯塔第二次亮起，镜头缓慢拉远，让人物和灯光停留在海岬两端。']
].map(([name,size,move,line,prompt],i)=>({
  id:i+1,name,size,move,line,prompt,art:`海岬暮色，手绘动画质感，${size}。${prompt.split('。')[0]}。`,
  model:0,imageModel:3,mode:'首帧生视频',imageMode:'图生图',qty:1,ref:0,
  cut:0,approved:i<2||i===3,view:i===2?1:0,notes:[],pending:false,
  takes:[{v:i===2?1:0,model:'剪辑初稿'},{v:i===2?0:1,model:'分镜备选'}]
}));
let writer=5, s=shots[2], order=[...shots], type='video', compare=false, subs=false, pendingOnly=false, localOnly=false;
let elapsed=10,playing=false,then=0,timer,limit=100,spent=0,held=0;
const jobs=[];
const byId=id=>shots.find(sh=>sh.id===+id);
const shotStart=()=>order.indexOf(s)*5;
const permitted=m=>m.on&&(!localOnly||m.local);
const enabled=kind=>models.filter(m=>m.type===kind&&permitted(m));
function currentModel(sh=s,kind=type){
  const preferred=models[kind==='video'?sh.model:sh.imageModel];
  return permitted(preferred)?preferred:enabled(kind)[0];
}
const unavailable=kind=>(localOnly?'仅内网 · 暂无可用':'暂未启用')+({video:'视频',image:'图像',text:'写作'})[kind]+'模型';
const chosen=sh=>sh.takes[sh.cut].v;
const view=sh=>sh.takes[sh.view].v;
function toast(text){
  clearTimeout(timer);$('toast').textContent=text;$('toast').hidden=false;
  timer=setTimeout(()=>$('toast').hidden=true,3400);
}
function modal(name,html){
  pause();$('modal').classList.remove('zoom');$('dialogTitle').textContent=name;$('content').innerHTML=html;
  if(!$('modal').open)$('modal').showModal();
  $('modal').scrollTop=0;
}
function close(){ $('modal').close() }
function renderList(){
  const prev=$('list').scrollLeft;
  const arr=order.filter(sh=>document.body.classList.contains('simple')||!pendingOnly||!sh.approved||sh===s);
  $('filter').innerHTML=(pendingOnly?'待审及当前':'全部镜头')+icon('down');
  $('list').innerHTML=arr.map(sh=>btn('shot',thumb(sh.id,chosen(sh))+`<div><b><span>${pad(sh.id)}</span>${sh.name}</b><small><span class="${sh.pending?'soft':sh.approved?'good':'warm'}">${sh.pending?'生成中':sh.approved?'已采纳':'待审核'}</span> · 5 秒</small></div>`,sh.id,'shot'+(sh===s?' active':''))).join('');
  $('list').scrollLeft=prev;
  const active=$('list').querySelector('.active');
  if(active){
    const list=$('list'),r=active.getBoundingClientRect(),b=list.getBoundingClientRect();
    if(r.right>b.right||r.left<b.left)list.scrollLeft+=r.left-b.left-14;
    if(r.bottom>b.bottom||r.top<b.top)list.scrollTop+=r.top-b.top-4;
  }
}
function renderPreview(){
  window.refreshDirector?.();
  $('shotName').innerHTML=`<span>镜头 ${pad(s.id)}</span>${s.name}<small>${s.size} · ${s.move}</small><em class="${s.approved?'good':'warm'}">${s.approved?'V'+(s.cut+1)+' 已采纳':'待审核'}</em>`;
  $('still').src=src(s.id,view(s));$('still').alt=s.name+'，候选 V'+(s.view+1);
  $('compare').setAttribute('aria-pressed',compare);
  $('wipe').hidden=!compare;
  if(compare){
    const alt=s.view===s.cut?(s.view+1)%s.takes.length:s.cut;
    $('other').src=src(s.id,s.takes[alt].v);$('leftV').textContent=`V${alt+1}${alt===s.cut?' · 剪辑':''}`;
    $('rightV').textContent=`V${s.view+1} · ${s.cut===s.view?'剪辑':'预览'}`;
  }
  $('caption').textContent=s.line;$('caption').hidden=!subs||compare||!s.line;
  $('subs').setAttribute('aria-pressed',subs);
  const active=s.approved&&s.cut===s.view, noteCount=s.notes.filter(n=>n.v===s.view).length;
  $('takes').innerHTML=`<h3>版本</h3><div class="takesList">${s.takes.map((t,i)=>btn('take',thumb(s.id,t.v)+`<span>V${i+1}${s.cut===i?(s.approved?'':' · 入剪'):s.view===i?' · 预览':''}</span>${s.approved&&s.cut===i?icon('ok'):''}`,i,'take'+(s.view===i?' active':''))).join('')}</div>
  <div class="takeActions">${btn('review',icon('chat')+'批注'+(noteCount?' '+noteCount:''))}${btn('adopt',active?icon('ok')+'已采纳':'采纳入剪','',active?'adopted':'',active)}</div>`;
  const cur=$('takes').querySelector('.active');
  cur.parentNode.scrollLeft=cur.offsetLeft-4;
}
function renderTimeline(){
  $('chosen').textContent=shots.filter(sh=>sh.approved).length+' / 6 已采纳';
  $('tracks').innerHTML=`<div class="ruler">${'<b aria-hidden="true"></b>'.repeat(30)}${order.map((sh,i)=>`<span style="left:${100*i/6}%">${tc(i*5)}</span>`).join('')}</div>
    <div class="tracklabel">${icon('video')}画面</div>
    <div class="trackrow">${order.map(sh=>btn('clip',thumb(sh.id,chosen(sh))+`<b>${pad(sh.id)} · V${sh.cut+1}</b>`,sh.id,'track'+(s===sh?' active':''))).join('')}</div>
    <div class="tracklabel">${icon('subs')}字幕</div>
    <div class="trackrow">${order.map(sh=>btn('editline',`<span>${safe(sh.line||'添加字幕')}</span>`,sh.id,'track')).join('')}</div>
    <div id="cursor"><em></em></div>`;
  renderClock();
}
function renderClock(){
  $('time').textContent=tc(elapsed);
  $('cursor').firstElementChild.style.left=elapsed/30*100+'%';
  $('play').innerHTML=icon(playing?'pause':'play');
  $('play').setAttribute('aria-label',playing?'暂停预演':'播放分镜预演');
}
function renderParams(){
  const video=type==='video',mode=video?s.mode:s.imageMode,m=currentModel();
  const modes=video?['首帧生视频','文本生视频']:['图生图','文生图'];
  $('params').innerHTML=`<div class="switches">${btn('mode',icon('video')+'视频','video',video?'on':'')}${btn('mode',icon('image')+'分镜图','image',video?'':'on')}</div>
  <label for="model">生成模型</label>
  <select id="model" ${m?'':'disabled'}>${m?enabled(type).map(x=>option(x.id,x.name+' · '+x.provider,m.id)).join(''):option('',unavailable(type),'')}</select>
  ${!m?'<p>可继续编辑提示词、预演和选版。调整模型配置后再试拍。</p>':''}
  <label for="inputMode">生成方式</label>
  <select id="inputMode">${modes.map(n=>option(n,n,mode)).join('')}</select>
  ${mode===modes[0]?`<div class="label">${video?'首帧':'参考图'}</div>${btn('refs',thumb(s.id,s.takes[s.ref].v)+`<div>镜头 ${pad(s.id)} · V${s.ref+1}<small>更换${video?'首帧':'参考图'}</small></div>${icon('right')}`,'','ref')}`:''}
  <label for="prompt">${video?'动作与运镜':'画面描述'}</label>
  <textarea id="prompt" maxlength="1200">${safe(video?s.prompt:s.art)}</textarea>
  <div class="row"><label>输出规格<select disabled><option>${video?'5 秒 · 720p':'16:9 · 720p'}</option></select></label>
  <label>候选数量<select id="qty">${[1,2].map(n=>option(n,n+' 个',s.qty)).join('')}</select></label></div>`;
  $('prompt').oninput=e=>{s[video?'prompt':'art']=e.target.value;quote()};
  $('model').onchange=e=>{s[video?'model':'imageModel']=+e.target.value;quote()};
  $('qty').onchange=e=>{s.qty=+e.target.value;quote()};
  $('inputMode').onchange=e=>{s[video?'mode':'imageMode']=e.target.value;renderParams()};
  quote();
}
const cost=(sh,kind,qty)=>currentModel(sh,kind).rate*(kind==='video'?5:1)*qty;
function quote(){
  window.refreshDirector?.();
  if(!currentModel()){
    $('quote').textContent='已暂停提交，保留已有素材和剪辑';
    $('create').disabled=true;
    $('create').textContent=unavailable(type);
    return;
  }
  const price=cost(s,type,s.qty),video=type==='video',balance=limit-spent-held;
  $('quote').innerHTML=`<div class="row"><span>预估 <b>${price}</b> 点</span><span>模拟余额 ${balance} 点</span></div>`;
  const warn=s.pending?'本镜生成中…':!(video?s.prompt:s.art).trim()?'请填写描述':price>balance?'预算不足':'';
  $('create').disabled=!!warn;
  $('create').innerHTML=warn||icon('spark')+(video?'模拟生成视频':'模拟生成分镜图');
}
function render(){renderList();renderPreview();renderParams();renderTimeline()}
function select(sh,cut=false){
  pause();s=sh;compare=false;elapsed=shotStart();if(cut)s.view=s.cut;render();
}
function pause(){playing=false;cancelAnimationFrame(then);if($('cursor'))renderClock()}
function play(start=false){
  if(playing&&!start)return pause();
  if(start||elapsed>=30)elapsed=0;
  playing=true;compare=false;
  const at=performance.now()-elapsed*1000;
  let prev=-1;
  function tick(t){
    if(!playing)return;
    elapsed=Math.min(30,(t-at)/1000);
    const i=Math.min(5,Math.floor(elapsed/5));
    if(i!==prev){s=order[i];s.view=s.cut;prev=i;render()}
    renderClock();
    if(elapsed>=30)return pause();
    then=requestAnimationFrame(tick);
  }
  tick(performance.now());
}


function admin(){
  modal('团队实例 · 管理员视图',`<p>私有部署演示。不收集密钥。更改仅在本页有效，刷新后恢复。</p>
    <label class="item"><input type="checkbox" id="localOnly" ${localOnly?'checked':''}><div>仅内网 · 禁止素材外发<small>暂停所有外部模型的新请求，保留原有勾选。已提交的任务不受影响。</small></div></label>
    <p id="policySummary" role="status" class="notice"></p>
    ${['video','image','text'].map((k,i)=>`<h3>${['视频生成','图像生成','剧本写作'][i]}</h3>`+models.filter(m=>m.type===k).map(m=>`<label class="item"><input type="checkbox" name="model" value="${m.id}" ${m.on?'checked':''}><div>${m.name}<small>${m.provider} · ${m.local?'内网处理':'素材外发'}${m.rate?' · 模拟 '+m.rate+' 点 / '+(k==='image'?'张':'秒'):''}</small></div></label>`).join('')).join('')}
    <h3>团队可用 Skill</h3>
    ${StudioSkills.catalog.map(k=>`<label class="item"><input type="checkbox" name="teamSkill" value="${k.id}" ${teamSkills.includes(k.id)?'checked':''}><div>${k.title}<small>内置 · v${k.version}</small></div></label>`).join('')}
    <label for="budget">本集模拟预算上限（已用 ${spent} 点，预留 ${held} 点）</label><input id="budget" type="number" min="0" step="1" max="10000" value="${limit}">
    <p id="error" role="alert"></p><div class="actions">${btn('close','取消')}${btn('saveAdmin','应用到工作台','','solid')}</div>`);
  const showPolicy=()=>{
    const counts={video:0,image:0,text:0};
    for(const box of document.querySelectorAll('input[name=model]')){
      const m=models[+box.value];
      box.disabled=$('localOnly').checked&&!m.local;
      box.closest('label').classList.toggle('policyOff',box.disabled);
      if(!box.disabled&&box.checked)counts[m.type]++;
    }
    $('policySummary').textContent=`可用模型　视频 ${counts.video} · 图像 ${counts.image} · 写作 ${counts.text}`+
      (!counts.video?'。视频试拍将暂停，可继续预演和剪辑。':'');
  };
  $('localOnly').onchange=showPolicy;
  document.querySelectorAll('input[name=model]').forEach(box=>box.onchange=showPolicy);
  showPolicy();
}
function saveAdmin(){
  const ids=Array.from(document.querySelectorAll('input[name=model]:checked'),c=>+c.value);
  const cap=$('budget').valueAsNumber;
  if(!Number.isInteger(cap)||cap<spent+held||cap>10000)return $('error').textContent=`上限须为 ${spent+held} 至 10000 的整数。`;
  limit=cap;models.forEach(m=>m.on=ids.includes(m.id));
  teamSkills=Array.from(document.querySelectorAll('input[name=teamSkill]:checked'),c=>c.value);
  if(activePlan?.kind==='skills')retire('管理员配置已更新，请打开 Skill 重新报价。');
  localOnly=$('localOnly').checked;
  document.querySelector('.demo').textContent=localOnly?'仅内网演示':'演示';
  close();renderParams();toast(localOnly?'已暂停外部请求，原剪辑保留':'团队配置已更新，提交前请核对模型');
}
function script(id){
  const sh=byId(id)||s,writers=enabled('text');
  modal('剧本 · 暮色信号',`<p>第 1 集 · 海岬外景 · 黄昏　/　30 秒短片</p>
  <p>一座熄灭七年的灯塔，回应了阿遥的呼唤。镜头编号跟随原文，调整剪辑顺序不会改动剧本。</p>
  <label for="writer">写作模型（管理员授权）</label><select id="writer" ${writers.length?'':'disabled'}>${writers.length?writers.map(m=>option(m.id,m.name+' · '+m.provider,writer)).join(''):option('',unavailable('text'),'')}</select>
  ${shots.map(x=>`<label class="scriptline" for="line${x.id}">${pad(x.id)}　${x.name}　·　${x.size}</label><input id="line${x.id}" maxlength="60" value="${safe(x.line)}">`).join('')}
  <p>本例只改旁白和字幕。已入剪画面不变。模拟精简使用本地预写文本。</p>
  <div class="actions">${btn('shorten','模拟精简旁白','','',!writers.length)}${btn('saveScript','更新字幕轨','','solid')}</div>`);
  if(id)$('line'+sh.id).focus();
}
function library(){
  modal('资产库 · 暮色信号',`<p>本集引用的定稿。打开镜头核对画面，已采纳的版本保持原引用。</p>
    ${[['阿遥 · 造型 2','橙色风衣，黑背包，围巾向左。',[2,3,5,6],2,'50%'],['南岬灯塔 · 造型 1','红白塔身。第 4 镜亮灯，之前保持熄灭。',[1,3,4,5,6],4,'68%'],['海岬 · 暮色','日落过渡到蓝调时刻。',[1,2,3,4,5,6],1,'22%']].map(([n,desc,ids,i,pos])=>`<div class="item"><img class="portrait" style="object-position:${pos} center" src="${src(i,0)}" alt=""><div><h3>${n}</h3><small>${desc}</small><div class="row">${ids.map(i=>btn('jump',pad(i),i,'flat')).join('')}</div></div></div>`).join('')}
    ${skillLibrary()}
    <div class="actions">${btn('skills','制作设定')}${btn('makeArt','打开本镜图像生成','','solid')}</div>`);
}
function refs(){
  modal('选择镜头 '+pad(s.id)+' 的参考图',s.takes.map((t,i)=>`<div class="item">${thumb(s.id,t.v)}<div>V${i+1} · ${t.model}<small>${i===s.cut?'剪辑使用中':'分镜候选'}</small></div>${btn('useRef',i===s.ref?'已选':'使用',i,i===s.ref?'':'solid')}</div>`).join(''));
}
function review(){
  const current=s.notes.filter(n=>n.v===s.view);
  modal(`镜头 ${pad(s.id)} · V${s.view+1} 批注`,`
  <img class="focal" src="${src(s.id,view(s))}" alt="">
  ${current.map(n=>`<p>${tc(shotStart()+n.time)}　${safe(n.text)}</p>`).join('')||'<p>这个版本还没有批注。</p>'}
  <label for="note">在 ${tc(elapsed)} 添加批注</label><textarea id="note" placeholder="例如，塔灯请在下一镜再亮起。" maxlength="300"></textarea>
  <div class="actions">${btn('close','返回')}${btn('addNote','保存批注','','solid')}</div>`);
}
function cutEditor(draft=order.map(a=>a.id)){
  modal('调整剪辑顺序',`<p>使用上下按钮排序。每镜 5 秒，字幕跟随。镜头号固定。</p>
  <div id="sort">${draft.map((id,i)=>{const sh=byId(id);return `<div class="item" data-id="${id}">${thumb(id,chosen(sh))}<div>${pad(id)}　${sh.name}<small>${tc(i*5)} · V${sh.cut+1} · ${sh.approved?'已采纳':'待审核'}</small></div><button data-action="up" data-arg="${i}" aria-label="上移" ${i?'':'disabled'}>${icon('up')}</button><button data-action="down" data-arg="${i}" aria-label="下移" ${i===5?'disabled':''}>${icon('down')}</button></div>`}).join('')}</div>
  <div class="actions">${btn('close','取消')}${btn('saveCut','应用顺序','','solid')}</div>`);
}
const sortedIds=()=>Array.from($('sort').children,el=>+el.dataset.id);
function batch(selected){
  if(!enabled('video').length)return modal('批量试拍',`<p class="notice">${unavailable('video')}，无法提交视频任务。</p><p>原剪辑不变。仍可使用已有分镜预演或手动调整字幕。</p><div class="actions">${btn('close','返回')}${btn('admin','模型配置','','solid')}</div>`);
  modal('批量试拍 · 每镜一个视频候选',`<p>默认选中待审核镜头。每镜沿用自己的参考图、提示词和视频模型，原剪辑保留。</p>
  ${order.map(sh=>`<label class="item"><input type="checkbox" name="batch" value="${sh.id}" ${sh.pending||!sh.prompt.trim()?'disabled':(selected?selected.includes(sh.id):!sh.approved)?'checked':''}>${thumb(sh.id,view(sh))}<div>${pad(sh.id)} ${sh.name}<small>${sh.pending?'生成中':!sh.prompt.trim()?'缺少动作描述':currentModel(sh,'video').name+' · '+cost(sh,'video',1)+' 点'}</small></div></label>`).join('')}
  <div class="actions">${btn('close','返回')}${btn('batchCheck','核对清单','','solid',!order.some(sh=>(selected?selected.includes(sh.id):!sh.approved)&&!sh.pending&&sh.prompt.trim()))}</div>`);
}
let draftJobs=[];
function check(ids,kind,bulk=false){
  if(!ids.length||!enabled(kind).length)return;
  draftJobs=ids.map(id=>{
    const sh=byId(id),m=currentModel(sh,kind),qty=bulk?1:sh.qty;
    const mode=kind==='video'?sh.mode:sh.imageMode;
    return {sh,m,kind,qty,mode,price:cost(sh,kind,qty),ref:mode.startsWith('文')?null:sh.ref,prompt:kind==='video'?sh.prompt:sh.art};
  });
  const sum=draftJobs.reduce((t,j)=>t+j.price,0),balance=limit-spent-held,external=draftJobs.some(j=>!j.m.local);
  modal('提交前核对',`<p class="notice">${external?'按此方案，带「外发」标记的内容将发送到对应第三方。':'本次选择内网处理。'}原型只切换预绘图，不会发出请求或扣费。</p>
  ${draftJobs.map(({sh,m,mode,ref,qty,price,prompt})=>`<div class="item">${ref===null?'':thumb(sh.id,sh.takes[ref].v)}<div><h3>${pad(sh.id)}　${sh.name} · ${m.name}</h3>
  <small>${m.local?'内网':'外发'}至 ${m.provider} · ${mode} × ${qty}<br>提示词${ref!==null?' + V'+(ref+1)+' 画面':''}</small><p>${safe(prompt)}</p></div>${price} 点</div>`).join('')}
  <p>预估 ${sum} 点，剩余 ${balance} 点。${sum>balance?'已超出预算，请减少镜头或联系管理员。':'完成后进入候选区，原剪辑不变。'}</p>
  <div class="actions">${btn(bulk?'reviseBatch':'close','返回修改')}${btn('dispatch','确认模拟生成','','solid',sum>balance)}</div>`);
}
const inFlight=j=>['模拟生成中','等待分镜图','等待上游'].includes(j.status);
function dispatch(batchRun=null, approvedItems=null){
  const list=approvedItems||draftJobs;draftJobs=[];close();
  if(!list.length||list.some(j=>!permitted(j.m)||j.sh.pending||!j.prompt.trim())||list.reduce((n,j)=>n+j.price,0)>limit-spent-held)return toast('清单或余额已变化，请重新核对');
  function begin(j,delay){
    const {sh,price,m,qty}=j;
    j.status='模拟生成中';
    j.timer=setTimeout(()=>{
      const base=sh.takes.length;
      for(let k=0;k<qty;k++){
        sh.takes.push({v:(base+k)%3,model:m.name,kind:j.kind,prompt:j.prompt,ref:j.ref,mode:j.mode});
      }
      j.status='完成';j.version=base;sh.pending=false;held-=price;spent+=price;
      const next=list.find(step=>step.source===j);
      if(next){
        if(permitted(next.m)){
          next.ref=base;sh.pending=true;begin(next,1800);
        }else{
          next.status='策略已变，未提交';held-=next.price;
        }
      }
      if(s===sh&&!playing&&!$('modal').open&&!compare){s.view=base;renderPreview()}
      renderList();quote();updateCount();batchRun?.();
      if($('modal').open&&$('jobList'))tasks();
      else if(!$('modal').open)toast(`镜头 ${pad(sh.id)} · V${base+1} 已就绪，原剪辑不变`);
    },delay);
  }
  for(const j of list){
    j.sh.pending=true;held+=j.price;jobs.unshift(j);
    if(j.source)j.status='等待分镜图';
    else begin(j,2200+list.indexOf(j)*350);
  }
  updateCount();renderList();quote();toast(`已加入 ${list.length} 个模拟任务`);
}
function updateCount(){
  const n=jobs.filter(inFlight).length;
  $('running').textContent=n;$('running').hidden=!n;
}
function tasks(){
  modal('任务中心',`<p>本集模拟预算 ${limit} 点 · 已用 ${spent} 点 · 预留 ${held} 点</p><div id="jobList">
    ${jobs.map((j,i)=>`<div class="item"><div>${j.skill?skillLabel(j):'镜头 '+pad(j.sh.id)} · ${j.m.name}<small>${j.status} · ${j.price} 点</small></div>${j.version!==undefined?btn('jobView','查看 V'+(j.version+1),i):j.asset?btn('assetView','看设定',i):''}</div>`).join('')||'<p>暂无新任务。可从镜头生成区试拍，或批量选择镜头。</p>'}</div>
    <div class="actions">${btn('batch','批量试拍','','solid')}</div>`);
}
function deliver(){
  const open=order.filter(sh=>!sh.approved).map(sh=>pad(sh.id));
  modal('导出 · 暮色信号',`<p>6 个镜头 · 30 秒 · 16:9。使用时间线上的版本。</p>
  <p class="notice">${open.length?'镜头 '+open.join('、')+' 还未通过审核，导出为审阅稿。':'全部镜头已采纳。'}本样稿可下载字幕和分镜清单。实际视频渲染留给正式版。</p>
  <div class="item"><div>字幕文件 <small>按当前剪辑顺序排列，UTF-8</small></div>${btn('srt','下载 SRT')}</div>
  <div class="item"><div>分镜清单 <small>包含时间码、采纳状态、剪辑选版、插画文件名和批注</small></div>${btn('json','下载 JSON')}</div>
  <div class="actions">${btn('start','从头预演','','solid')}</div>`);
}
function download(ext){
  const items=order.map((sh,i)=>({id:sh.id,shot:sh.name,inSeconds:i*5,outSeconds:i*5+5,subtitle:sh.line,version:sh.cut+1,file:frameName(sh.id,chosen(sh)),approved:sh.approved,notes:sh.notes.map(n=>({v:n.v+1,shotSeconds:n.time,sequenceSeconds:i*5+n.time,text:n.text}))}));
  const format=t=>'00:'+tc(t)+',000';
  const data=ext==='json'?JSON.stringify({demo:true,title:'暮色信号',shots:items},null,2):items.filter(x=>x.subtitle.trim()).map((x,i)=>`${i+1}\r\n${format(x.inSeconds)} --> ${format(x.outSeconds)}\r\n${x.subtitle}\r\n`).join('\r\n');
  const a=document.createElement('a');a.download='暮色信号-'+(shots.some(x=>!x.approved)?'审阅稿':'已采纳')+'.'+ext;
  a.href=URL.createObjectURL(new Blob([data],{type:ext==='json'?'application/json':'text/plain;charset=utf-8'}));a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
}


const actions={
  close,admin,saveAdmin,library,refs,review,tasks,batch:()=>batch(),dispatch:()=>dispatch(),export:deliver,
  reviseBatch:()=>batch(draftJobs.map(j=>j.sh.id)),
  script:()=>script(),cut:()=>cutEditor(),json:()=>download('json'),srt:()=>download('srt'),
  shot:id=>select(byId(id)),clip:id=>select(byId(id),true),jump:id=>{close();select(byId(id));window.scrollTo(0,0)},
  board:()=>modal('分镜表 · 剪辑顺序',order.map((sh,i)=>`<div class="item">${thumb(sh.id,chosen(sh))}<div><h3>${pad(sh.id)}　${sh.name}</h3><small>${tc(i*5)} · ${sh.size} · ${sh.move}<br>V${sh.cut+1} · ${sh.approved?'已采纳':'待审核'}</small></div>${btn('jump','查看',sh.id)}</div>`).join('')+`<div class="actions">${btn('batch','批量试拍')}${btn('start','从头预演','','solid')}</div>`),
  filter:()=>{pendingOnly=!pendingOnly;renderList()},
  compare:()=>{pause();compare=!compare;renderPreview()},
  subs:()=>{subs=!subs;renderPreview()},
  expand:()=>{modal(s.name+' · V'+(s.view+1),`<img class="focal" src="${src(s.id,view(s))}" alt="${s.name}"><p>${safe(s.line)}</p>`);$('modal').classList.add('zoom')},
  take:v=>{pause();s.view=+v;renderPreview()},
  adopt:()=>{pause();s.cut=s.view;s.approved=true;compare=false;renderList();renderTimeline();renderPreview();toast(`镜头 ${pad(s.id)} 已采用 V${s.cut+1}，其他镜头不变`)},
  prev:()=>select(order[(order.indexOf(s)+5)%6]),next:()=>select(order[(order.indexOf(s)+1)%6]),
  play:()=>play(),start:()=>{close();pause();play(true);window.scrollTo(0,0)},
  mode:key=>{pause();type=key;renderParams()},
  makeArt:()=>{close();type='image';renderParams();$('model').scrollIntoView({block:'nearest'})},
  addNote:()=>{
    const note=$('note').value.trim();if(!note)return $('note').focus();
    s.notes.push({v:s.view,time:Math.floor(elapsed-shotStart()),text:note});close();renderPreview();toast('已保存到当前版本');
  },
  editline:id=>script(id),
  shorten:()=>['灯塔灭了七年。','我又来了。','听见就亮灯吧。','风停了。','看错了吗？','又亮了。'].forEach((t,i)=>$('line'+(i+1)).value=t),
  saveScript:()=>{if(!$('writer').disabled)writer=+$('writer').value;shots.forEach(sh=>sh.line=$('line'+sh.id).value.trim());close();subs=true;compare=false;renderTimeline();renderPreview();toast('字幕轨已更新，画面未变')},
  useRef:i=>{s.ref=+i;close();renderParams()},
  create:()=>check([s.id],type),
  batchCheck:()=>check(Array.from(document.querySelectorAll('input[name=batch]:checked'),el=>+el.value),'video',true),
  jobView:i=>{const job=jobs[i];close();job.sh.view=job.version;select(job.sh);window.scrollTo(0,0)},
  saveCut:()=>{order=sortedIds().map(byId);close();select(s);toast('画面与字幕顺序已同步')},
  up:i=>move(+i,-1),down:i=>move(+i,1)
};
function move(i,delta){
  const ids=sortedIds(),next=i+delta;
  if(next<0||next>=ids.length)return;
  [ids[i],ids[next]]=[ids[next],ids[i]];cutEditor(ids);
}
document.addEventListener('click',e=>{
  const el=e.target.closest('[data-action]');
  if(!el||el.disabled)return;
  actions[el.dataset.action](el.dataset.arg);
});
$('slider').oninput=e=>$('wipe').style.setProperty('--split',e.target.value+'%');
document.addEventListener('change',e=>{
  if(e.target.name==='batch')document.querySelector('[data-action="batchCheck"]').disabled=!document.querySelector('input[name=batch]:checked');
});
document.addEventListener('keydown',e=>{
  if($('modal').open||/INPUT|TEXTAREA|SELECT|BUTTON/.test(e.target.tagName)||e.altKey||e.ctrlKey||e.metaKey)return;
  if(e.key===' '){e.preventDefault();play()}
  if(e.key==='ArrowLeft')actions.prev();
  if(e.key==='ArrowRight')actions.next();
});
render();

