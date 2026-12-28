'use strict';
// Chat and the precision editor operate on the same shot objects.
const compact = matchMedia('(max-width:810px),(max-width:1100px) and (orientation:portrait)');
const simple = () => document.body.classList.contains('simple');
const requestBox = $('request');
let activePlan = null, lastCard = '', rewriting = null;
const runs = [];
function workspace(kind) {
  pause();
  document.body.classList.toggle('simple', kind === 'simple');
  document.body.classList.remove('watch');
  for (const el of $('workspace').children) el.setAttribute('aria-pressed', el.dataset.arg === kind);
  render();
  window.scrollTo(0, 0);
  if (simple()) scrollConversation();
}
function openScene() {
  if (simple() && compact.matches) document.body.classList.add('watch');
  renderList();
  if (simple() && !compact.matches) $('still').scrollIntoView({block:'nearest'});
  else window.scrollTo(0, 0);
}
function scrollConversation() {
  $('conversation').scrollTop = $('welcome').hidden ? $('conversation').scrollHeight : 0;
}
function refreshDirector() {
  $('allowance').innerHTML = (localOnly?'仅内网 · ':'')+'剩余 '+(limit-spent-held)+' 点'+icon('tune');
  const key = [s.id,s.view,s.cut,s.pending].join('-');
  if (key === lastCard) return;
  lastCard = key;
  $('sceneCard').innerHTML = thumb(s.id,view(s))+`<div><strong>${pad(s.id)}　${s.name}</strong><small>${s.pending?'生成中':'预览 V'+(s.view+1)} · 查看画面</small></div>${icon('right')}`;
  const scope = $('scope').value || 'current';
  $('scope').innerHTML = option('current','当前镜头 '+pad(s.id),scope)+option('waiting','所有待审核镜头',scope)+option('all','整集 · 6 镜',scope)+(scope.startsWith('ids:')?option(scope,'已选 '+rangeText(scope.slice(4).split(',')),scope):'');
}
window.refreshDirector = refreshDirector;
function reply(text, user=false) {
  $('welcome').hidden = true;
  $('watchAgain').hidden = false;
  const el=document.createElement(user?'p':'div');
  el.className=user?'user':'response';
  if (user) el.textContent=text;
  else el.innerHTML=`<h3>${icon('chat')}导演助手</h3><p>${safe(text)}</p><div class="result"></div>`;
  $('messages').append(el);
  scrollConversation();
  return el.lastElementChild;
}
function compose(text) {
  requestBox.value=text;
  requestBox.dispatchEvent(new Event('input'));
  requestBox.focus();
}
const shortLines=['灯塔灭了七年。','我又来了。','听见就亮灯吧。','风停了。','看错了吗？','又亮了。'];
const rangeText=ids=>ids.map(pad).join('、');
function findIds(input) {
  const text=input.replace(/[一二三四五六七八九十]/g,c=>String('一二三四五六七八九十'.indexOf(c)+1)).replaceAll('两','2');
  const numbers = [...text.matchAll(/(?:第\s*|镜头\s*|^|[、,，和及与]\s*)(\d+)(?=\s*(?:[、,，和及与]|号|镜|$|改|做|拍|的|，))/g)].map(m=>+m[1]);
  const single=text.match(/(?:第|镜头)\s*(\d+)\s*(?:个)?(?:镜|号|[，, ]|$)/);
  if (single) numbers.push(+single[1]);
  const range=text.match(/(?:第|镜头)?\s*(\d+)\s*(?:到|至|-|~)\s*(\d+)\s*镜/);
  if (range) {
    const [a,b]=range.slice(1).map(Number);
    return a>=1&&a<=b&&b<=6 ? shots.filter(sh=>sh.id>=a&&sh.id<=b).map(sh=>sh.id) : [-1];
  }
  const first=text.match(/(前|后)(\d+)(?:个)?镜/);
  if (first) return +first[2]>0&&+first[2]<=6?order.slice(...(first[1]==='前'?[0,+first[2]]:[-first[2]])).map(sh=>sh.id):[-1];
  if(numbers.length) return [...new Set(numbers)];
  const group=/待审|没通过|未通过/.test(text)?'waiting':/整集|全片|全部|所有|每[个]?镜|六镜|6镜/.test(text)?'all':/当前|这[个]?镜/.test(text)?'current':$('scope').value;
  if(group.startsWith('ids:'))return group.slice(4).split(',').map(Number);
  return group==='current'?[s.id]:order.filter(sh=>group==='all'||!sh.approved).map(sh=>sh.id);
}
function signature(ids) {
  return JSON.stringify([localOnly,models.map(m=>m.on),limit,order.map(x=>x.id),ids.map(id=>{
    const x=byId(id);
    return [x.prompt,x.art,x.line,x.model,x.imageModel,x.mode,x.imageMode,x.ref,x.cut,x.approved,x.qty,x.takes.length];
  })]);
}
function retire(message='这份提案已撤回，未扣点。') {
  if(!activePlan)return;
  activePlan.box.innerHTML=`<small>${safe(message)}</small>`;
  activePlan=null;
}
function editPlan(plan) {
  const key='ids:'+plan.ids.join(',');
  const previous=$('scope').querySelector('[value^="ids:"]');
  previous?.remove();
  $('scope').add(new Option('已选 '+rangeText(plan.ids),key));
  $('scope').value=key;
  rewriting=plan;
  compose(plan.text);
}
function offer(plan,text) {
  retire('已有更新的提案，原清单已失效。');
  const box=reply(text);
  const ids=[...new Set(plan.items.map(i=>i.sh.id))];
  activePlan={...plan,box,signature:signature(ids),ids,expires:Date.now()+300000};
  const sum=plan.items.reduce((n,i)=>n+i.price,0);
  const balance=limit-spent-held;
  const over=sum>balance;
  const rows=ids.map(id=>{
    const steps=plan.items.filter(i=>i.sh.id===id);
    const i=steps[0];
    const sh=i.sh;
    const ref=i.ref!=null?sh.takes[i.ref].v:chosen(sh);
    const desc=steps.map(i=>i.m?`${safe(i.m.name)} · ${i.mode} × ${i.qty} · ${i.price} 点<br>${i.m.local?'内网':'外发'}至 ${safe(i.m.provider)} · 提示词${i.source?' + 本镜新分镜图':i.ref!=null?' + V'+(i.ref+1)+' 画面':''}`:safe(i.line)).join('<br>');
    return `<div class="item">${thumb(sh.id,ref)}<div><b>${pad(sh.id)}　${sh.name}</b><small>${desc}</small></div></div>`;
  }).join('');
  const detail=plan.items.map(i=>`<p>${pad(i.sh.id)}　${i.mode||''} ${safe(i.prompt||i.sh.line)}</p>`).join('');
  const draft=plan.kind==='script';
  const label=draft?'应用旁白':`确认生成 · ${sum} 点`;
  const waiting=ids.filter(id=>!byId(id).approved);
  const reduce=over&&ids.length>1?'<div class="operations">'+
    (waiting.length&&waiting.length<ids.length?btn('reducePlan','只做待审 '+rangeText(waiting),waiting.join(',')):'')+
    btn('reducePlan','先试一镜 · '+pad(ids.includes(s.id)?s.id:ids[0]),ids.includes(s.id)?s.id:ids[0])+'</div>':'';
  box.innerHTML=rows+`<details><summary>${draft?'查看原旁白':'查看逐镜提示词'}</summary>${detail}</details>
    <span class="total">${ids.length} 镜 · ${plan.items.length} 项 · <strong>预估 ${sum} 点</strong> · 余额 ${balance} 点</span>
    <p class="warn">${over?'超出预算 '+(sum-balance)+' 点。缩小范围后会重新报价。':draft?'只改旁白和字幕，原画面保留。':'报价 5 分钟有效。一次确认执行整批，不会实际外发或扣费。'}</p>${reduce}
    <div class="operations">${btn('acceptPlan',label,'','solid',over)}${btn('revisePlan','修改')}${btn('cancelPlan','取消')}</div>
    ${draft&&ids.length===6?btn('quoteStory','用这份脚本估算分镜和视频费用','', 'flat'):''}`;
  scrollConversation();
}
function draftScript(text,ids) {
  const brief=/脚本|剧本|宣传片|短剧|漫剧|写.{0,10}故事/.test(text);
  const quoteLine=text.match(/(?:旁白|台词|字幕).*?(?:改成|改为|换成|写成|说|[：:])[：:\s]*[“"「]?(.+?)[”"」]?$/);
  if(/(?:改成|改为|换成|写成)[：:]?$/.test(text))return reply('请写下新的旁白，例如「第 3 镜旁白改成：等我回来」。');
  if(quoteLine&&quoteLine[1].length>60)return reply('演示中每句最多 60 字，请缩短后再试。');
  if(quoteLine&&!brief&&ids.length>1)return reply('请指定单个镜号，例如「第 3 镜旁白改成 等我回来」。');
  if(!enabled('text').length&&!quoteLine)return reply('未启用写作模型。你仍可在剧本里手动改台词。');
  const seed=text.split(/[：:]/).at(-1).replace(/^(请|帮我|写|拍|一条|一部|30秒|关于|的)+/g,'').replace(/[，。！].*$/,'').slice(0,24)||'一封迟来的信';
  const lines=/宣传片|产品|品牌/.test(text)?
    [seed+'，从这里开始。','每次路过，都想多停一会儿。','看得见的细节，藏着时间。','这一刻，只留给你。','把喜欢的日常带回家。','下一次，和你在这里见。']:
    [seed+'。','她沿着旧路，走回海边。','她轻声问，听得见吗？','雾里，有一束光亮了。','她跑过那座桥。','原来，等待也会有回音。'];
  const selected=brief?order:ids.map(byId);
  const items=selected.map((sh,i)=>({sh,price:0,line:brief?lines[i]:quoteLine?quoteLine[1]:sh.line===originalLines[sh.id-1]?shortLines[sh.id-1]:sh.line.slice(0,14)}));
  offer({kind:'script',text,items},brief?'按一句话模板拟了 30 秒旁白草稿，每镜 5 秒。沿用样片画面。':'这是拟改的旁白。确认后同步到字幕轨。');
}
const originalLines=shots.map(sh=>sh.line);
function send(input=requestBox.value,forcedIds) {
  const text=input.trim();
  if(!text)return;
  pause();
  if(input===requestBox.value){requestBox.value='';$('send').disabled=true}
  reply(text,true);
  const prior=activePlan||rewriting;
  rewriting=null;
  if(/^(取消|算了|撤回)[。！]?$/.test(text)){
    if(!activePlan)return reply('没有待确认的清单。正在执行的批次可在进度消息中停止。');
    retire();return reply('已撤回，没有启动任务。');
  }
  if(/^(确认|开始|执行|同意|好的|好)[。！]?$/.test(text)){
    return reply(activePlan?'请点击清单上的确认按钮，避免误操作。':'请先描述想拍的内容。');
  }
  if(/多少|余额|预算|费用|报价/.test(text)&&!/生成|试拍|画|改成|立绘|多视图|设定|三视图|参考图|场景|拆镜|风格|全流程|完整流程|技能|skill/i.test(text))return reply(`上限 ${limit} 点，已用 ${spent} 点，执行中预留 ${held} 点，剩余 ${limit-spent-held} 点。这里只计算模拟点数。`);
  if(/进度|状态|哪几镜|几镜待审/.test(text))return reply(`已采纳 ${shots.filter(sh=>sh.approved).length} 镜。待审核镜号 ${rangeText(order.filter(sh=>!sh.approved).map(sh=>sh.id))||'无'}。正在生成 ${jobs.filter(inFlight).length} 项。`);
  if(/^(导出|交付)/.test(text))return deliver();
  if(/^(预演|播放)/.test(text))return actions.start();
  retire('需求已更新，旧清单已失效。');
  const follow=prior&&(prior.text===text||/^(那就|只|先只|还是|改用|换用|换成|改为|再|用 ?(?:Grok|Seedance)|加上|把范围)/i.test(text)||
    prior.kind==='skills'&&/^(?:先)?(?:不要|不用|不做|不试拍|去掉|取消|加个|补上|沿用)/.test(text));
  const explicit=/(?:第|镜头)\s*[0-9一二三四五六七八九十]|待审|全部|整集|这[个]?镜|当前|[前后][两一二三四五六0-9]/.test(text);
  const ids=forcedIds||(follow&&!explicit?prior.ids:findIds(text));
  if($('scope').value.startsWith('ids:')){$('scope').value='current';$('scope').querySelector('[value^="ids:"]').remove()}
  if(ids.some(id=>!byId(id)))return reply('这个样片只有 01 至 06 镜。请换一个镜号。');
  if(!ids.length)return reply('当前没有符合条件的镜头。试试选择「整集」。');
  if(/三视图|多视图|立绘|角色设定|人物设定|画风|统一风格|风格统一|场景图|场景参考|参考图|技能|skill|全流程|完整流程|拆镜|拆解剧本|只做设定/i.test(text)||(follow&&prior.kind==='skills')){
    return suggestSkills(text,ids,follow?prior:null);
  }
  if(/旁白|字幕|台词|脚本|剧本|宣传片|短剧|漫剧|写.{0,10}故事/.test(text))return draftScript(text,ids);
  const kind=/图|插画|定妆|画分镜/.test(text)&&!/视频|试拍/.test(text)?'image':/视频|拍|运镜|推近|推进|镜头|动画|慢动作|雨夜|画面/.test(text)?'video':follow?prior.kind:null;
  const story=prior?.kind==='script'&&/画分镜.*视频/.test(text)?prior.items:follow?prior.story:null;
  const chain=kind==='video'&&(/(?:分镜|画图|生图|出图).*(?:再|然后|接着|转|后).*?(?:视频|试拍)/.test(text)||(follow&&prior.chain&&!/只(?:画|拍|生成视频)/.test(text)));
  if(chain&&!enabled('image').length)return reply(unavailable('image')+'，暂时无法先画分镜再试拍。');
  if(!['image','video'].includes(kind))return reply('离线版能试拍、画分镜、改旁白和查预算。试试「第 3 镜镜头缓慢推进」或「写一个脚本：海边的来信」。');
  const length=text.match(/(\d+)\s*秒/);
  if(length&&kind==='video'&&Number(length[1])!==5&&!(Number(length[1])===30&&ids.length===6))return reply('演示版每镜固定 5 秒。可以试拍一镜，或选择整集 6 镜共 30 秒。');
  const named=[[/grok/i,1],[/seedance/i,0],[/万相/,2],[/gemini/i,3],[/comfyui|团队图像|内网图像/i,4],[/seedream/i,7]].find(([re])=>re.test(text));
  const model=named&&models[named[1]];
  if(model&&(!permitted(model)||model.type!==kind))return reply(`${model.name} 未获授权或与当前任务类型不符。请切换模型或查看团队配置。`);
  if(!enabled(kind).length)return reply(unavailable(kind)+'。可继续写作、审片或使用其他已启用的模型。');
  const selected=ids.map(byId);
  if(selected.some(sh=>sh.pending))return reply('所选镜头中仍有任务进行中。等它完成，或重新指定其他镜头。');
  const direction=follow&&prior.direction!=null?prior.direction:
    text.replace(/^(用这份草稿给整集画分镜，再生成视频|给待审镜头先画分镜，再生成视频|试拍这些镜头)$/,'')
        .replace(/^(?:请|帮我)?(?:生成视频|画分镜图|试拍这一镜)(?:，|$)/,'').trim();
  const items=selected.map(sh=>{
    const previous=follow&&prior.kind===kind?prior.items.find(i=>i.sh===sh&&i.kind===kind):null;
    const m=model||(follow&&prior.namedModel?.type===kind?prior.namedModel:null)||previous?.m||currentModel(sh,kind);
    const qty=chain?1:/[两二2](?:个|张|版|份)/.test(text)?2:/[一1](?:个|张|版|份)/.test(text)?1:previous?.qty||sh.qty;
    const mode=chain?'首帧生视频':/文生图/.test(text)?'文生图':/图生图/.test(text)?'图生图':/文生视频|文本生视频/.test(text)?'文本生视频':/图生视频|首帧生视频/.test(text)?'首帧生视频':previous?.mode||(kind==='video'?sh.mode:sh.imageMode);
    const line=story?.find(i=>i.sh===sh)?.line;
    const prompt=(kind==='video'?sh.prompt:sh.art)+(line?'\n脚本参考　'+line:'')+(direction?'\n本次要求　'+direction:'');
    return {sh,m,kind,qty,mode,prompt,price:m.rate*(kind==='video'?5:1)*qty,ref:mode.startsWith('文')?null:sh.ref};
  });
  if(items.some(i=>!permitted(i.m)||!i.prompt.trim()))return reply('原模型已停用或镜头缺少描述。请在专业模式补充参数后重试。');
  if(chain){
    const boards=items.map(j=>{
      const sh=j.sh,m=currentModel(sh,'image');
      const line=story?.find(i=>i.sh===sh)?.line;
      const board={sh,m,kind:'image',qty:1,mode:sh.imageMode,prompt:sh.art+(line?'\n脚本参考　'+line:'')+(direction?'\n本次要求　'+direction:''),price:m.rate,ref:sh.imageMode==='文生图'?null:sh.ref};
      j.source=board;j.ref=null;
      return board;
    });
    return offer({kind,items:[...boards,...items],text,chain:true,story,direction,namedModel:model||(follow&&prior.namedModel)},(story?'草稿仅用作提示词，原字幕保留。':'')+'每镜先画一张分镜图，再用新图试拍 5 秒。两步各出一版，只需确认一次，保留原剪辑。');
  }
  offer({kind,items,text,direction,namedModel:model||(follow&&prior.namedModel)},`准备${kind==='video'?'试拍视频，每镜 5 秒':'绘制分镜图'}。结果会放进候选区，保留原剪辑。`);
}
function progress(run) {
  const done=run.list.filter(j=>j.status==='完成');
  const pending=run.list.filter(inFlight);
  const stopped=run.list.length-done.length-pending.length;
  const settled=done.reduce((n,j)=>n+j.price,0);
  const nearBottom=$('conversation').scrollHeight-$('conversation').scrollTop-$('conversation').clientHeight<60;
  run.box.innerHTML=`<p class="${pending.length?'soft':'good'}">完成 ${done.length} / ${run.list.length} 项 · 已用 ${settled} 点${stopped?' · 停止 '+stopped+' 项':''}</p>`+
    run.list.map(j=>`<div class="item">${thumb(j.sh.id,j.version==null?chosen(j.sh):j.sh.takes[j.version].v)}<div>${pad(j.sh.id)}　${j.sh.name}<small>${j.status} · ${j.m.name} × ${j.qty}</small></div>${j.version==null?'':btn('resultView','看 V'+(j.version+1),runs.indexOf(run)+'-'+run.list.indexOf(j))}</div>`).join('')+
    `<div class="operations">${pending.length?btn('stopBatch','停止未完成任务',runs.indexOf(run)):btn('tasks','任务明细')}</div>`;
  if(nearBottom)scrollConversation();
}
function acceptPlan() {
  if(!activePlan)return;
  const plan=activePlan;
  if(plan.kind==='skills')return acceptSkills(plan);
  if(Date.now()>=plan.expires||plan.signature!==signature(plan.ids)||plan.items.some(i=>i.sh.pending&&plan.kind!=='script')||plan.items.reduce((n,i)=>n+i.price,0)>limit-spent-held){
    retire(Date.now()>=plan.expires?'清单已过期，请重新发送要求。':'镜头、预算或模型状态已变化。请重新核对。');
    editPlan(plan);
    return;
  }
  if(plan.kind==='script'){
    const original=plan.items.map(i=>[i.sh,i.sh.line]);
    plan.items.forEach(i=>i.sh.line=i.line);
    retire('已更新字幕轨。');
    subs=true;renderPreview();renderTimeline();
    const box=reply('旁白已应用。可以从头看节奏，或继续试拍。');
    box.innerHTML=`<div class="operations">${btn('start','从头预演')}${btn('chatVideo','试拍这些镜头',plan.ids.join(','))}<button class="undo">撤销修改</button></div>`;
    box.querySelector('.undo').onclick=()=>{
    if(plan.items.some(i=>i.sh.line!==i.line))return toast('旁白已有新版本，请打开剧本核对');
      original.forEach(([sh,line])=>sh.line=line);
      renderTimeline();renderPreview();box.textContent='已恢复之前的旁白。';
    };
  }else{
    plan.box.querySelector('.operations').remove();
    plan.box.querySelector('.warn').textContent='已按以上清单确认。';
    activePlan=null;
    const run={list:plan.items,box:reply('正在执行这批模拟任务，完成后可逐镜选版。')};
    runs.push(run);
    dispatch(()=>progress(run),run.list);
    progress(run);
  }
  scrollConversation();
}
const originalActions={...actions};
Object.assign(actions,{
  workspace,openScene,backChat:()=>{pause();document.body.classList.remove('watch');scrollConversation()},
  example:id=>{
    if(id==='brief')return compose('写一个 30 秒脚本：女孩在海边等一封迟来的信');
    send(id==='video'?'镜头推近一点，试拍 5 秒':'给待审镜头先画分镜，再生成视频');
  },
  quick:id=>{
    const text=requestBox.value.trim();
    if(id==='line'&&!text)return compose(`第 ${s.id} 镜旁白改成：`);
    send(id==='line'?(/旁白|字幕|台词/.test(text)?text:`第 ${s.id} 镜旁白改成：`+text):(id==='video'?'生成视频':'画分镜图')+(text?'，'+text:''));
    compose('');
  },
  send:()=>send(),acceptPlan,
  reducePlan:value=>{
    const ids=value.split(',').map(Number);
    send('只做第 '+rangeText(ids)+' 镜',ids);
  },
  quoteStory:()=>send('用这份草稿给整集画分镜，再生成视频',activePlan.ids),
  cancelPlan:()=>{retire();rewriting=null},
  revisePlan:()=>{
    if(activePlan.kind==='skills')return openSkills('edit');
    const plan=activePlan;retire('正在修改，旧清单已撤回。');
    editPlan(plan);
  },
  chatVideo:ids=>send('试拍这些镜头',ids.split(',').map(Number)),
  stopBatch:id=>{
    const run=runs[id];
    if(run.skills)return run.stop();
    for(const j of run.list)if(inFlight(j)){
      clearTimeout(j.timer);j.status='已停止';j.sh.pending=false;held-=j.price;
    }
    progress(run);renderList();quote();updateCount();
  },
  resultView:key=>{
    const [i,k]=key.split('-');
    const j=runs[i].list[k];
    j.sh.view=j.version;select(j.sh);openScene();
  },
  makeArt:()=>{workspace('pro');originalActions.makeArt()},
  jump:id=>{originalActions.jump(id);openScene()},
  start:()=>{openScene();originalActions.start()},
  jobView:id=>{originalActions.jobView(id);openScene()}
});
requestBox.oninput=()=>{$('send').disabled=!requestBox.value.trim()};
requestBox.onkeydown=e=>{
  if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&!compact.matches){
    e.preventDefault();send();
  }
};
$('scope').onchange=()=>{if($('scope').value==='current')requestBox.focus()};
compact.addEventListener('change',()=>{document.body.classList.remove('watch');renderList()});
workspace(location.hash==='#pro'?'pro':'simple');

