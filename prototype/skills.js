'use strict';
const {catalog:skillList,ids:skillIds,lookup:skillById,compile:compileSkills,hasActor}=StudioSkills;
let teamSkills=[...skillIds], lastSkills=[...skillIds];
const sheetURL='character.webp';
const presets={full:skillIds,art:['style','character','scene'],shoot:['board','motion']};
const savedCombos=[];
const localRule={name:'项目模板',provider:'团队实例',local:true,on:true,rate:0};
const styleGuide='暮色手绘 · 深蓝阴影、橙红风衣、暖色轮廓光。保持硬边笔触，避免写实皮肤。';
const costume='阿遥 · 造型 2。橙色连帽风衣，黑色短发，橙红围巾，黑背包带金色标记。保持背包带与兜帽轮廓。';
const setting='南岬 · 暮色。用全景标明海湾两岸，补红白灯塔细节。04 镜才亮灯。';
const sheet=()=>`<figure class="turnaround"><img src="${sheetURL}" alt="阿遥的橙色风衣、围巾与黑背包四格造型设定示例"><figcaption><span>正面</span><span>侧面</span><span>背面</span><span>配件</span></figcaption></figure>`;
const skillLabel=j=>(j.sh?pad(j.sh.id)+' · ':'')+j.skill.title;
const sumSkills=items=>items.reduce((n,j)=>n+j.price,0);
const skillVersions=selected=>selected.map(id=>id+'@'+skillById(id).version);
const skillSignature=(selected,ids)=>JSON.stringify([signature(ids),skillVersions(selected),teamSkills,models.map(m=>m.rate),spent+held]);
function buildSkillPlan(selected,ids,note='',videoId=null){
  const graph=compileSkills(selected,ids,teamSkills);
  const items=[];
  const using=id=>selected.includes(id);
  for(const {skill,shot,key,needs} of graph){
    const sh=shot?byId(shot):null;
    const {kind,id,units}=skill;
    const m=kind==='local'?localRule:kind==='video'&&videoId!=null?models[videoId]:currentModel(sh||byId(ids[0]),kind);
    if(!m||!permitted(m)||kind!=='local'&&m.type!==kind)throw Error(unavailable(kind)+'。请调整组合或模型配置。');
    if(sh?.pending)throw Error('镜头 '+pad(sh.id)+' 正在生成，请换一镜或稍后重试。');
    if(sh&&!(kind==='image'?sh.art:sh.prompt).trim())throw Error('请先补齐镜头 '+pad(sh.id)+' 的画面或运镜描述。');
    const parents=needs.map(dep=>items.find(j=>j.key===dep));
    const ref=id==='motion'&&!using('board')?sh.ref:null;
    const guide=using('style')?'本批画风表':'定稿画风 V1';
    const source=using('breakdown')?'本批拆镜表':'原剧本';
    const character=using('character')?'本批角色图':'阿遥造型 2';
    const location=using('scene')?'本批场景图':'南岬参考 V1';
    let input,prompt,output;
    if(id==='breakdown'){
      input='剧本 · '+rangeText(ids)+' 镜';
      prompt=ids.map(i=>{const x=byId(i);return pad(i)+' '+x.name+' · '+x.size+' · '+x.move+' · '+(hasActor(i)?'阿遥':'空镜')+' · '+x.line}).join('\n');
      output='出镜与运镜表';
    }else if(id==='style'){
      input='海岬样图 V1';prompt=styleGuide;output='画风表';
    }else if(id==='character'){
      input=source+'摘录、'+guide+'、造型 2';prompt=costume+' '+styleGuide;output='三视图与细节 · 4 张';
    }else if(id==='scene'){
      input=source+'摘录、'+guide+'、南岬参考 V1';prompt=setting+' '+styleGuide;output='全景与地标 · 2 张';
    }else if(id==='board'){
      input=[source+'摘录',guide,hasActor(shot)?character:'',location].filter(Boolean).join('、');
      prompt=[sh.art,styleGuide,hasActor(shot)?costume:'',setting].join(' ');output='分镜图 · 1 张';
    }else{
      input=ref==null?'本镜新分镜图':'首帧 V'+(ref+1);prompt=sh.prompt;output='视频 · 5 秒';
    }
    items.push({skill,key,sh,parents,kind,m,ref,qty:kind==='image'?units:1,price:m.rate*units,input,output,
      prompt:prompt+(note?'\n创作要求　'+note:''),mode:skill.title});
  }
  const chosen=skillIds.filter(using);
  return {kind:'skills',selected:chosen,ids:[...ids],items,note,videoId,
    text:note||'组合制作 · '+chosen.map(id=>skillById(id).title).join('、'),
    signature:skillSignature(chosen,ids),expires:Date.now()+300000};
}
function openSkills(preset){
  const editing=activePlan?.kind==='skills'?activePlan:null;
  const selected=presets[preset]||editing?.selected||lastSkills;
  const ids=editing?.ids||(simple()?findIds(''):[s.id]);
  const scope='ids:'+ids.join(',');
  const scopes=[[scope,'选中镜头 '+(rangeText(ids)||'无')],['current','当前镜头 '+pad(s.id)],['waiting','所有待审核镜头'],['all','整集 · 6 镜'],['pick','自选镜头']];
  modal('制作 Skill',`<div id="skillPanel">
    <section>
      <div id="presets">${btn('skillPreset','全流程','full')}${btn('skillPreset','只做设定','art')}${btn('skillPreset','分镜试拍','shoot')}</div>
      <div id="skillChoices">${skillList.map(k=>{
        const allowed=teamSkills.includes(k.id);
        return `<label><input name="skill" type="checkbox" value="${k.id}" ${allowed&&selected.includes(k.id)?'checked':''} ${allowed?'':'disabled'}><span><strong>${k.title}</strong><small>${allowed?k.description:'管理员已暂停'}</small></span><small>${k.scope==='shot'?'逐镜':'共享'}</small></label>`;
      }).join('')}</div>
      <details id="savedCombos">
        <summary>我的组合<span id="comboCount"></span></summary>
        <small>只保存勾选的 Skill。两种模式共用，刷新后清空。</small>
        <div id="comboList"></div>
        <div class="comboName"><input id="comboName" aria-label="新组合名称" placeholder="例如，角色与分镜" maxlength="24">${btn('saveCombo','保存组合')}</div>
        <small id="comboNotice" role="status"></small>
      </details>
    </section>
    <section class="skillSample">
      <h3>阿遥 · 造型 2 <small>设定示例</small></h3>
      ${sheet()}
      <p>统一用暮色手绘风。角色与场景整批只做一套，未勾选的设定沿用项目定稿。</p>
      <label for="skillScope">制作范围</label>
      <select id="skillScope">${scopes.filter((_,i)=>i!==1||ids.length!==1||ids[0]!==s.id).map(([id,name])=>option(id,name,scope)).join('')}</select>
      <div id="skillShots" role="group" aria-label="选择一个或多个镜头">${order.map(sh=>`<button data-action="toggleShot" data-arg="${sh.id}" aria-label="镜头 ${pad(sh.id)} ${sh.name}" aria-pressed="${ids.includes(sh.id)}">${thumb(sh.id,chosen(sh))}${pad(sh.id)}</button>`).join('')}</div>
      <label for="skillNote">补充要求（可选）</label>
      <textarea id="skillNote" maxlength="600" placeholder="例如，风吹向左，保留背包的金色标记">${safe(editing?.note||requestBox.value)}</textarea>
      <small>离线模板演示，要求会写入计划，预绘图保持不变。</small>
    </section>
  </div>
  <div class="skillFooter"><div id="skillTotal" role="status"></div>${btn('skillQuote','查看方案与报价','','solid')}</div>`);
  const selection=()=>Array.from(document.querySelectorAll('input[name=skill]:checked'),el=>el.value);
  const shotButtons=[...$('skillShots').querySelectorAll('button')];
  const pickedShots=()=>shotButtons.filter(b=>b.getAttribute('aria-pressed')==='true').map(b=>Number(b.dataset.arg));
  const setShots=value=>{
    const shots=value===scope?ids:value==='current'?[s.id]:order.filter(x=>value==='all'||!x.approved).map(x=>x.id);
    for(const b of shotButtons)b.setAttribute('aria-pressed',String(shots.includes(Number(b.dataset.arg))));
  };
  const build=()=>{
    const shotsInScope=pickedShots();
    if(!shotsInScope.length)throw Error('请点选至少一个镜头。');
    const note=$('skillNote').value.trim();
    return buildSkillPlan(selection(),shotsInScope,note,/grok/i.test(note)?1:/seedance/i.test(note)?0:editing?.videoId);
  };
  const refresh=()=>{
    const choices=selection();
    document.querySelectorAll('#presets button').forEach(el=>el.setAttribute('aria-pressed',String(presets[el.dataset.arg].join()===choices.join())));
    try{
      const plan=build(),price=sumSkills(plan.items);
      const tip=choices.includes('character')&&!plan.ids.some(hasActor)?'全是空镜，取消角色多视图可节省 '+plan.items.find(j=>j.skill.id==='character').price+' 点。':price>limit-spent-held?'超出余额，可在报价中缩小范围。':'预估点数，确认报价后才执行。';
      $('skillTotal').innerHTML=`${choices.length} 个 Skill · ${plan.ids.length} 镜 · <b>${price} 点</b><small>${tip}</small>`;
      document.querySelector('[data-action=skillQuote]').disabled=false;
    }catch(e){
      $('skillTotal').textContent=e.message;
      document.querySelector('[data-action=skillQuote]').disabled=true;
    }
  };
  $('skillPanel').onchange=e=>{
    if(e.target.id==='skillScope'&&e.target.value!=='pick')setShots(e.target.value);
    refresh();
  };
  $('skillNote').oninput=refresh;
  actions.toggleShot=id=>{
    const button=shotButtons.find(b=>b.dataset.arg===id);
    button.setAttribute('aria-pressed',String(button.getAttribute('aria-pressed')!=='true'));
    $('skillScope').value='pick';
    refresh();
  };
  const applyCombo=choices=>{
    document.querySelectorAll('input[name=skill]').forEach(el=>el.checked=!el.disabled&&choices.includes(el.value));
    refresh();
  };
  const listCombos=()=>{
    $('comboCount').textContent=savedCombos.length?' · '+savedCombos.length:'';
    $('comboList').innerHTML=savedCombos.map(({name,choices},i)=>{
      const blocked=choices.some(id=>!teamSkills.includes(id));
      return `<div><span>${safe(name)}<small>${choices.map(id=>skillById(id).title).join('、')}${blocked?' · 含已停用项':''}</small></span>${btn('useCombo','套用',i,'',blocked)}${btn('removeCombo','移除',i,'flat')}</div>`;
    }).join('');
  };
  actions.skillPreset=name=>applyCombo(presets[name]);
  actions.saveCombo=()=>{
    const name=$('comboName').value.trim(),choices=selection(),notice=$('comboNotice');
    if(!name){notice.textContent='请输入组合名称。';$('comboName').focus();return}
    if(savedCombos.some(c=>c.name===name)){notice.textContent='已有同名组合，请换个名字。';return}
    try{compileSkills(choices,[s.id],teamSkills)}catch(e){notice.textContent=e.message;return}
    savedCombos.push({name,choices});
    $('comboName').value='';
    notice.textContent='已保存。可在普通和专业模式下套用。';
    listCombos();
  };
  actions.useCombo=i=>{
    const {choices,name}=savedCombos[i];
    if(choices.some(id=>!teamSkills.includes(id)))return;
    applyCombo(choices);
    $('comboNotice').textContent='已套用「'+name+'」，镜头和补充要求保持不变。';
  };
  actions.removeCombo=i=>{
    savedCombos.splice(Number(i),1);listCombos();
    $('comboNotice').textContent='已移除组合，当前勾选保持不变。';
  };
  listCombos();
  actions.skillQuote=()=>{
    try{
      const plan=build();close();workspace('simple');
      reply('使用 '+plan.selected.length+' 个 Skill · 镜头 '+rangeText(plan.ids)+(plan.note?'\n'+plan.note:''),true);
      if(requestBox.value.trim()===plan.note){requestBox.value='';$('send').disabled=true}
      showSkillPlan(plan);
    }catch(e){$('skillTotal').textContent=e.message}
  };
  refresh();
}
function suggestSkills(text,ids,prior){
  if(/^(?:打开|查看)?(?:skill|技能)(?:列表|中心)?$/i.test(text))return openSkills();
  const follow=prior?.kind==='skills';
  const terms={
    breakdown:'拆镜|拆解剧本',style:'画风|风格',character:'立绘|角色设定|人物设定|三视图|多视图',
    scene:'场景|参考图',board:'分镜',motion:'视频|试拍'
  };
  // A narrower deliverable replaces the old combination. Narrowing the shot range keeps it.
  const only=/只(?:要|做|留|保留|生成|画|出)(?:(?:第|镜头)\s*[\d一二三四五六、，和\s]+镜的?)?(?:角色|人物|设定|立绘|三视图|多视图|分镜|视频|试拍|场景|画风|拆镜)/.test(text);
  const picked=new Set(follow&&!only?prior.selected:[]);
  if(/全流程|完整流程/.test(text))skillIds.forEach(x=>picked.add(x));
  if(/只做设定/.test(text))presets.art.forEach(x=>picked.add(x));
  for(const [id,term] of Object.entries(terms)){
    if(!new RegExp(term).test(text))continue;
    if(new RegExp('(?:不要|不用|不做|不|去掉|取消|沿用)(?:再|生成|做|已有|原有|角色|人物|统一)*(?:'+term+')').test(text)){
      picked.delete(id);
    }else{
      if(id==='motion'&&!only&&!/沿用.*首帧|只试拍/.test(text)&&![...picked].includes('motion'))picked.add('board');
      picked.add(id);
    }
  }
  if(!picked.size)return openSkills();
  const videoId=/grok/i.test(text)?1:/seedance/i.test(text)?0:follow?prior.videoId:null;
  const note=follow&&!only&&/^(只做第|改用|换用|只做待审)/.test(text)?prior.note:text;
  try{showSkillPlan(buildSkillPlan([...picked],ids,note,videoId))}
  catch(e){reply(e.message).innerHTML=btn('skills','调整 Skill')}
}
function showSkillPlan(plan){
  retire('组合已更新，请核对下方新报价。');
  lastSkills=plan.selected;
  const items=plan.items,sum=sumSkills(items),balance=limit-spent-held,over=sum>balance;
  const shared=items.filter(j=>!j.sh),perShot=items.filter(j=>j.sh);
  const box=reply(`已组合 ${lastSkills.length} 个 Skill。`+(shared.length?'设定整批共享。':'')+(perShot.length?'各镜独立出候选，保留原剪辑。':'只做前期准备，保留原定稿。'));
  activePlan={...plan,box};
  const rows=list=>list.map(j=>`<div class="skillLine"><b>${skillLabel(j)}<span>${j.price} 点</span></b><small>${j.output} · ${safe(j.m.name)}<br>${j.m.local?'内网':'外发'}至 ${j.m.provider} · ${j.kind==='local'?'':'提示词、'}${safe(j.input)}</small></div>`).join('');
  const detail=items.map(j=>`<p><b>${skillLabel(j)} · v${j.skill.version}</b><br>${j.parents.length?'等待 '+j.parents.map(skillLabel).join('、'):'使用现有输入'}<br>${safe(j.prompt)}</p>`).join('');
  const checks=lastSkills.map(id=>skillById(id)).map(k=>`<p><b>${k.title}</b><br>${safe(k.instructions.split('## 验收').at(-1).trim())}</p>`).join('');
  box.innerHTML=(shared.length?`<h4>整批共享 · ${sumSkills(shared)} 点</h4>${rows(shared)}`:'')+
    (perShot.length?`<h4>按镜制作 · ${sumSkills(perShot)} 点</h4>${rows(perShot)}`:'')+
    `<details><summary>查看依赖、版本与提示词</summary>${detail}</details>
    <details><summary>查看 Skill 验收标准</summary>${checks}</details>
    <span class="total">${plan.ids.length} 镜 · ${items.length} 项 · <strong>预估 ${sum} 点</strong> · 余额 ${balance} 点</span>
    <p class="warn">${over?'超出 '+(sum-balance)+' 点，请调整范围或组合。':'报价 5 分钟有效。一次确认执行整批，演示不会外发或扣费。'}</p>
    <div class="operations">${btn('acceptPlan','确认生成 · '+sum+' 点','','solid',over)}${btn('revisePlan','调整 Skill')}${btn('cancelPlan','取消')}
    ${over&&plan.ids.length>1&&perShot.length?btn('reducePlan','先试一镜 · '+pad(plan.ids[0]),plan.ids[0]):''}</div>`;
  scrollConversation();
}

function skillLibrary(){
  const ready=jobs.filter(j=>j.asset);
  if(!ready.length)return '';
  return '<h3 class="assetHeading">Skill 设定候选</h3>'+ready.map(j=>`<div class="item"><div>${skillLabel(j)} · ${j.asset}<small>${j.output} · ${j.m.name} · v${j.skill.version}</small></div>${btn('assetView','查看',jobs.indexOf(j))}</div>`).join('');
}
function assetView(index){
  const j=jobs[index];
  const preview={character:sheet(),style:`<img class="focal" src="${src(3,0)}" alt="暮色风格样片"><div class="palette" aria-label="色板">${['#101824','#245076','#bb6f60','#fe5021','#ffab47','#fff6c5'].map(c=>`<span style="background:${c}"></span>`).join('')}</div>`,
    scene:`<div class="locations"><img src="${src(1,0)}" alt="海湾全景"><img src="${src(4,0)}" alt="灯塔亮灯细节"></div>`,breakdown:''};
  modal(j.skill.title+' · '+j.asset,`${preview[j.skill.id]}<p class="skillText">${safe(j.prompt)}</p>
    <p>${safe(j.output)} · ${safe(j.m.name)} · ${j.price} 点 · Skill v${j.skill.version}<br>取材于 ${safe(j.input)} · 范围 ${rangeText(j.scope)} 镜</p>
    <p>预绘与模板示例。保留为本批候选，项目定稿未变。</p><div class="actions">${btn('library','返回资产库')}${btn('close','完成','','solid')}</div>`);
}
function acceptSkills(plan){
  if(Date.now()>=plan.expires||plan.signature!==skillSignature(plan.selected,plan.ids)||plan.items.some(j=>j.sh?.pending||!permitted(j.m)||!teamSkills.includes(j.skill.id))||sumSkills(plan.items)>limit-spent-held){
    retire('报价过期或输入、权限、余额已变化，请重新报价。');
    return openSkillsFrom(plan);
  }
  activePlan=null;
  plan.box.querySelector('.operations').remove();
  plan.box.querySelector('.warn').textContent='已确认整批。';
  const list=plan.items;
  const run={list,skills:true,box:reply('正在执行模拟任务。完成的设定可在资产库查看。')};
  const index=runs.push(run)-1;
  const involved=[...new Set(list.map(j=>j.sh).filter(Boolean))];
  for(const j of list){
    held+=j.price;j.status='等待上游';j.scope=plan.ids;jobs.unshift(j);
  }
  function update(){
    const done=list.filter(j=>j.status==='完成'),busy=list.some(inFlight);
    const pane=$('conversation'),stick=pane.scrollHeight-pane.scrollTop-pane.clientHeight<70;
    run.box.innerHTML=`<p class="${busy?'soft':done.length===list.length?'good':'warn'}">完成 ${done.length} / ${list.length} 项 · 已用 ${sumSkills(done)} 点${!busy&&done.length<list.length?' · 部分停止':''}</p>`+
      list.map((j,i)=>`<div class="item"><div>${skillLabel(j)}<small>${j.status} · ${j.output}</small></div>${j.asset?btn('runAsset','看设定',index+'-'+i):j.version!=null?btn('resultView','看 V'+(j.version+1),index+'-'+i):''}</div>`).join('')+
      `<div class="operations">${busy?btn('stopBatch','停止未完成任务',index):btn('tasks','任务明细')}</div>`;
    for(const sh of involved)sh.pending=list.some(j=>j.sh===sh&&inFlight(j));
    renderList();quote();updateCount();
    if($('modal').open&&$('jobList'))tasks();
    if(stick)scrollConversation();
  }
  function advance(){
    for(const j of list){
      if(j.status!=='等待上游')continue;
      const blocked=j.parents.some(p=>!inFlight(p)&&p.status!=='完成');
      if(blocked||!teamSkills.includes(j.skill.id)||!permitted(j.m)){
        j.status=blocked?'上游停止，未提交':'策略已变，未提交';held-=j.price;continue;
      }
      if(!j.parents.every(p=>p.status==='完成'))continue;
      j.status='模拟生成中';
      j.timer=setTimeout(()=>{
        if(!inFlight(j))return;
        if(j.sh){
          const sh=j.sh,base=sh.takes.length;
          const board=j.parents.find(p=>p.skill.id==='board');
          j.version=base;
          sh.takes.push({v:base%3,model:j.m.name,kind:j.kind,prompt:j.prompt,mode:j.mode,ref:board?.version??j.ref,
            skill:j.skill.id+'@'+j.skill.version,inputs:j.parents.map(p=>p.key+'-'+(p.asset||'V'+(p.version+1)))});
          if(s===sh&&!playing&&!$('modal').open&&!compare){s.view=base;renderPreview()}
        }else j.asset='候选 '+(index+1);
        held-=j.price;spent+=j.price;j.status='完成';advance();
      },j.kind==='local'?500:j.kind==='video'?1700:1100);
    }
    update();
  }
  run.stop=()=>{
    for(const j of list)if(inFlight(j)){
      clearTimeout(j.timer);held-=j.price;j.status='已停止';
    }
    update();
  };
  advance();scrollConversation();
}
function openSkillsFrom(plan){
  const box=reply('请按最新配置核对原来的制作范围和组合。');
  box.innerHTML=btn('skills','查看 Skill');
  lastSkills=plan.selected;
  const key='ids:'+plan.ids.join(',');
  $('scope').querySelector('[value^="ids:"]')?.remove();
  $('scope').add(new Option('已选 '+rangeText(plan.ids),key));$('scope').value=key;
  compose(plan.note);scrollConversation();
}
Object.assign(actions,{skills:openSkills,assetView,runAsset:key=>{
  const [batch,item]=key.split('-');
  assetView(jobs.indexOf(runs[batch].list[item]));
}});
if(location.hash==='#skills')openSkills('full');
