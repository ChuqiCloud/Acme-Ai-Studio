'use strict';
// Same deterministic fixture for the browser and Pi. No code from SKILL.md is executed.
globalThis.StudioSkills=(()=>{
  const catalog=globalThis.studioCatalog;
  const ids=catalog.map(skill=>skill.id);
  const lookup=id=>catalog.find(skill=>skill.id===id);
  const hasActor=id=>[2,3,5,6].includes(id);
  // Limited Chinese commands for the offline sample. The UI still requires a quote and a click.
  const selectForChat=(text,previous=[])=>{
    const terms={
      breakdown:'拆镜|拆解剧本',style:'画风|风格',character:'(?:角色|人物)?(?:立绘|三视图|多视图)|角色设定|人物设定|角色细节',
      scene:'场景|参考图',board:'分镜',motion:'视频|试拍'
    };
    const only=/只(?:要|做|留|保留|生成|画|出|拍)(?:(?:第|镜头)\s*[\d一二三四五六、，和\s]+镜的?)?(?:角色|人物|设定|立绘|三视图|多视图|分镜|视频|试拍|场景|画风|风格|拆镜)/.test(text);
    const picked=new Set(only?[]:previous);
    if(/全流程|完整流程/.test(text))ids.forEach(id=>picked.add(id));
    if(/只(?:做|要|出)设定/.test(text))['style','character','scene'].forEach(id=>picked.add(id));
    const skipped=new Set();
    for(const [id,term] of Object.entries(terms)){
      if(!new RegExp(term).test(text))continue;
      const reuse='(?:不要|不用|不必|无需|不做|不|别|去掉|取消|沿用|复用|使用现有|保留原有)(?:再|重新|生成|做|画|拍|原来|已经|已有|现有|原有|的|角色|人物|统一|制作|重做|重画)*';
      if(new RegExp(reuse+'(?:'+term+')').test(text)){
        skipped.add(id);
        picked.delete(id);
      }else{
        if(id==='motion'&&!only&&!picked.has(id)&&!skipped.has('board')&&!/(?:沿用|复用|已有|现有).*首帧/.test(text))picked.add('board');
        picked.add(id);
      }
    }
    return {selected:ids.filter(id=>picked.has(id)),only,skipped:[...skipped]};
  };
  const compile=(selected,shotIds,allowed=ids)=>{
    if(!selected.length||selected.some(id=>!lookup(id)||!allowed.includes(id)))throw Error('请选择团队已启用的 Skill。');
    if(!shotIds.length||new Set(shotIds).size!==shotIds.length||shotIds.some(id=>!Number.isInteger(id)||id<1||id>6))throw Error('请选择本集有效镜头。');
    const chosen=catalog.filter(skill=>selected.includes(skill.id));
    if(selected.includes('motion')&&!selected.includes('board')&&chosen.length>1)
      throw Error('新设定需要先画进分镜。请勾选「分镜构图」，或仅选「镜头试拍」沿用已有首帧。');
    const nodes=[];
    for(const skill of chosen){
      for(const shot of skill.scope==='shot'?shotIds:[null]){
        const needs=nodes.filter(node=>skill.after.includes(node.skill.id)&&(!node.shot||node.shot===shot)&&
          !(node.skill.id==='character'&&shot&&!hasActor(shot))).map(node=>node.key);
        nodes.push({key:skill.id+(shot?'-'+shot:''),skill,shot,needs});
      }
    }
    return nodes;
  };
  return {catalog,ids,lookup,compile,hasActor,selectForChat};
})();
