// In-memory feasibility check only. No HTTP, supplier credentials or live inference.
import { Agent } from '@earendil-works/pi-agent-core';
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { obj, arr, int, str } from '@earendil-works/pi-schema';
import { pathToFileURL } from 'node:url';
import '../prototype/registry.js';
import '../prototype/planner.js';
const {ids:catalogIds,lookup,compile}=globalThis.StudioSkills;

export const fixture = () => ({
  project:'p1', actor:'director', shotIds:[3,5,6], revision:8,
  policyVersion:1, route:'external-test-video', routeZone:'external', pointsPerSecond:3,
  balance:100, localOnly:false, canApprove:true,
  enabledSkills:[...catalogIds],skillRevision:1,pointsPerImage:2,imageRoute:'test-image',imageZone:'external'
});
function snapshot(ctx) {
  const {project, actor, shotIds, revision, policyVersion, route, routeZone, pointsPerSecond, localOnly}=ctx;
  const {enabledSkills,skillRevision,pointsPerImage,imageRoute,imageZone}=ctx;
  return JSON.stringify({project,actor,shotIds,revision,policyVersion,route,routeZone,pointsPerSecond,localOnly,
    enabledSkills,skillRevision,pointsPerImage,imageRoute,imageZone});
}
// Both values come from the trusted server directory in the proposed API.
const allowed = ctx => ctx.routeZone==='internal'||(ctx.routeZone==='external'&&!ctx.localOnly);
function skillGraph(ctx,ids,skills){
  if(!Array.isArray(skills)||new Set(skills).size!==skills.length)throw Error('invalid_skills');
  const nodes=compile(skills,ids,ctx.enabledSkills);
  return Object.freeze(nodes.map(({key,skill,needs,shot})=>{
    const {id,version,kind,units}=skill;
    const [route,zone,rate]=kind==='local'?['project-template','internal',0]:
      kind==='image'?[ctx.imageRoute,ctx.imageZone,ctx.pointsPerImage]:[ctx.route,ctx.routeZone,ctx.pointsPerSecond];
    if(!route||!(zone==='internal'||(zone==='external'&&!ctx.localOnly)))throw Error('out_of_scope');
    if(!Number.isSafeInteger(rate)||rate<0)throw Error('invalid_rate');
    return Object.freeze({key,id,version,shot,needs:Object.freeze(needs),route,zone,points:units*rate});
  }));
}

// Previews cannot approve anything. This gate represents a separate user-facing endpoint.
// In production the server loads the principal, project and policy in one DB transaction.
export function createGate(ctx) {
  const quotes=new Map();
  return {
    quote(ids,now=Date.now(),skills=null){
      if((!skills&&!allowed(ctx))||!ids.length||new Set(ids).size!==ids.length||ids.some(id=>!ctx.shotIds.includes(id)))throw Error('out_of_scope');
      const nodes=skills===null?null:skillGraph(ctx,ids,skills);
      const q=Object.freeze({id:crypto.randomUUID(),shotIds:Object.freeze([...ids]),expires:now+300000,
        ...(nodes?{nodes,reserved:nodes.reduce((total,n)=>total+n.points,0)}:
          {reserved:ctx.pointsPerSecond*5*ids.length,route:ctx.route,routeZone:ctx.routeZone})});
      quotes.set(q.id,{q,binding:snapshot(ctx)});
      return q;
    },
    approve({quoteId,actor,confirmed,key},now=Date.now()){
      const entry=quotes.get(quoteId);
      if(!ctx.canApprove||actor!==ctx.actor||confirmed!==true||!key||!entry)throw Error('approval_required');
      if(entry.batch){
        if(entry.key!==key||entry.actor!==actor)throw Error('already_consumed');
        return entry.batch;
      }
      if(entry.binding!==snapshot(ctx)||now>=entry.q.expires||(!entry.q.nodes&&!allowed(ctx)))throw Error('requote');
      if(entry.q.reserved>ctx.balance)throw Error('budget_exceeded');
      ctx.balance-=entry.q.reserved;
      entry.actor=actor;
      entry.key=key;
      entry.batch=Object.freeze({batchId:crypto.randomUUID(),reserved:entry.q.reserved,shotIds:entry.q.shotIds,nodes:entry.q.nodes});
      return entry.batch;
    }
  };
}

const result=data=>({content:[{type:'text',text:JSON.stringify(data)}],details:data});
export async function simulate({ctx=fixture(),ids=[3,5],skills=null,tool=skills?'plan_skills':'draft_plan'}={}){
  const fake=fauxProvider();
  const models=createModels();
  models.setProvider(fake.provider);
  const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
  fake.setResponses([
    call('read_project',{}),
    call(tool,{shotIds:ids,...(skills?{skills}:{})}),
    fauxAssistantMessage('请核对计划。')
  ]);
  const events=[],executed=[],blocked=[],errors=[];
  let draft=null,loaded=[];
  const definitions=ctx.enabledSkills.filter(id=>lookup(id)).map(id=>lookup(id));
  const agent=new Agent({
    streamFn:models.streamSimple.bind(models),
    initialState:{
      model:fake.getModel(),
      systemPrompt:'只读当前项目并提出镜头计划。提交由用户单独完成。可选 Skill 如下。\n'+
        definitions.map(k=>k.id+' '+k.description).join('\n'),
      tools:[
        {name:'read_project',label:'读取项目',description:'读取本集有权访问的镜号。',parameters:obj({}),
          async execute(){executed.push('read_project');return result({ids:ctx.shotIds,revision:ctx.revision})}},
        {name:'plan_skills',label:'组合制作 Skill',description:'只加载所选制作规范，并预览依赖和点数。',
          parameters:obj({shotIds:arr(int(),{minItems:1,maxItems:6,uniqueItems:true}),skills:arr(str(),{minItems:1,maxItems:6,uniqueItems:true})}),
          async execute(_id,args){
            const nodes=skillGraph(ctx,args.shotIds,args.skills);
            const chosen=definitions.filter(k=>args.skills.includes(k.id));
            loaded=chosen.map(k=>k.id);
            executed.push('plan_skills');
            draft={shotIds:[...args.shotIds],skills:loaded,nodes,revision:ctx.revision};
            return result({draft,guides:chosen.map(k=>({id:k.id,instructions:k.instructions}))});
          }},
        {name:'draft_plan',label:'拟订方案',description:'对选中的镜头提出每镜 5 秒的试拍方案。',
          parameters:obj({shotIds:arr(int(),{minItems:1,maxItems:6,uniqueItems:true})}),
          async execute(_id,args){
            executed.push('draft_plan');
            draft={shotIds:[...args.shotIds],secondsPerShot:5,revision:ctx.revision};
            return result(draft);
          }}
      ]},
    beforeToolCall:async({toolCall,args})=>{
      if((['draft_plan','plan_skills'].includes(toolCall.name)&&args.shotIds.some(id=>!ctx.shotIds.includes(id)))||
        (toolCall.name==='plan_skills'&&args.skills.some(id=>!ctx.enabledSkills.includes(id)||!lookup(id)))){
        blocked.push(toolCall.name);return {block:true,reason:'out_of_scope'};
      }
    }
  });
  agent.subscribe(event=>{
    events.push(event.type);
    if(event.type==='tool_execution_end'&&event.isError)errors.push(event.toolName);
  });
  await agent.prompt('给指定镜头各拍五秒，先列方案。');
  return {draft,loaded,executed,blocked,errors,events,requests:fake.state.callCount};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const ctx=fixture();
  const run=await simulate({ctx,skills:catalogIds});
  if(!run.draft)throw Error('no draft');
  console.dir({tools:run.executed,skills:run.loaded,events:[...new Set(run.events)],quote:createGate(ctx).quote(run.draft.shotIds,Date.now(),run.draft.skills),state:'等待用户确认',balance:ctx.balance},{depth:5});
}
