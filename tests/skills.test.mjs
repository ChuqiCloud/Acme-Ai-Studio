import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {simulate,fixture,createGate} from '../server/pi-spike.mjs';

const {ids,compile,catalog}=globalThis.StudioSkills;
test('every built-in instruction and manifest matches its offline bundle',()=>{
  const manifest=JSON.parse(readFileSync(new URL('../skills/catalog.json',import.meta.url)));
  assert.equal(catalog.length,6);
  assert.deepEqual(catalog.map(({instructions,description,...row})=>row),manifest);
  for(const k of catalog){
    const source=readFileSync(new URL('../skills/'+k.id+'/SKILL.md',import.meta.url),'utf8').replaceAll('\r','');
    assert(source.includes(k.instructions)&&source.includes('description: '+k.description));
    assert(k.instructions.includes('## 验收'));
  }
});
test('Pi loads only selected guides and returns deterministic steps',async()=>{
  const run=await simulate({skills:['scene','character','style']});
  assert.deepEqual(run.loaded,['style','character','scene']);
  assert.deepEqual(run.executed,['read_project','plan_skills']);
  assert.deepEqual(run.draft.nodes.map(n=>n.points),[0,8,4]);
});
test('disabled or unknown tools and out-of-scope shots cannot load guides',async()=>{
  const ctx={...fixture(),enabledSkills:['style']};
  for(const input of [{skills:['style','scene']},{skills:['network']},{skills:['style'],ids:[2]}]){
    const run=await simulate({ctx,...input});
    assert.equal(run.draft,null);
    assert.deepEqual(run.loaded,[]);
    assert.deepEqual(run.blocked,['plan_skills']);
  }
});
test('shared assets billed once, empty shots exclude actor, each clip binds its own board',()=>{
  const ctx={...fixture(),shotIds:[1,3]};
  const q=createGate(ctx).quote([1,3],0,ids);
  assert.equal(q.nodes.length,8);
  assert.equal(q.reserved,46);
  assert.equal(ctx.balance,100);
  assert.deepEqual(q.nodes[4].needs,['breakdown','style','scene']);
  assert(q.nodes[5].needs.includes('character'));
  assert.deepEqual(q.nodes[7].needs,['board-3']);
  assert.throws(()=>compile(['style','motion'],[3]),/分镜/);
  assert.throws(()=>q.nodes[4].needs.push('character'));
});
test('changing a Skill release, route, price or allowlist invalidates a quote',()=>{
  for(const patch of [{skillRevision:2},{enabledSkills:['style']},{imageRoute:'new'},{pointsPerImage:8}]){
    const ctx=fixture(),gate=createGate(ctx);
    const q=gate.quote([3],0,ids);
    Object.assign(ctx,patch);
    assert.throws(()=>gate.approve({quoteId:q.id,actor:ctx.actor,confirmed:true,key:'a'},1),/requote/);
    assert.equal(ctx.balance,100);
  }
});
test('local-only checks each branch and one confirmation reserves the approved combination once',()=>{
  const ctx={...fixture(),localOnly:true},gate=createGate(ctx);
  assert.throws(()=>gate.quote([3],0,['character']),/out_of_scope/);
  ctx.imageZone='internal';
  assert.throws(()=>gate.quote([3],0,ids),/out_of_scope/);
  const q=gate.quote([3],0,['style','character','scene']);
  const req={quoteId:q.id,actor:ctx.actor,key:'art',confirmed:true};
  const batch=gate.approve(req,10);
  assert.equal(gate.approve(req,11),batch);
  assert.equal(batch.nodes,q.nodes);
  assert.equal(ctx.balance,88);
});
