import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,simulate,createGate} from '../server/pi-spike.mjs';

test('Pi returns a draft, streams events and never spends',async()=>{
  const ctx=fixture(), run=await simulate({ctx});
  assert.deepEqual(run.executed,['read_project','draft_plan']);
  assert.deepEqual(run.draft.shotIds,[3,5]);
  assert.equal(run.requests,3);
  assert(run.events.includes('message_update'));
  assert.equal(run.events.at(-1),'agent_end');
  assert.equal(ctx.balance,100);
});
test('project guard blocks invalid shot scope before execution',async()=>{
  const run=await simulate({ids:[1,3]});
  assert.deepEqual(run.blocked,['draft_plan']);
  assert.deepEqual(run.executed,['read_project']);
  assert.equal(run.draft,null);
});
test('unregistered dispatch cannot submit a batch',async()=>{
  const run=await simulate({tool:'submit_batch'});
  assert.equal(run.draft,null);
  assert.deepEqual(run.executed,['read_project']);
  assert(run.errors.includes('submit_batch'));
});
test('schema blocks invalid argument types',async()=>{
  const run=await simulate({ids:[{}]});
  assert.deepEqual(run.executed,['read_project']);
  assert.equal(run.draft,null);
});
function setup(){
  const ctx=fixture(),gate=createGate(ctx);
  const q=gate.quote([3,5],0);
  const req={quoteId:q.id,actor:'director',key:'abc',confirmed:true};
  return {ctx,gate,q,req};
}
test('local-only projects can approve internal routes but never external or unclassified ones',()=>{
  const ctx={...fixture(),localOnly:true},gate=createGate(ctx);
  assert.throws(()=>gate.quote([3],0),/out_of_scope/);
  Object.assign(ctx,{route:'studio-local',routeZone:'internal'});
  const q=gate.quote([3],0);
  assert.equal(gate.approve({quoteId:q.id,actor:ctx.actor,confirmed:true,key:'local'},1).reserved,15);
  const other=gate.quote([5],1);
  ctx.routeZone='external';
  assert.throws(()=>gate.approve({quoteId:other.id,actor:ctx.actor,confirmed:true,key:'switch'},2),/requote/);
  Object.assign(ctx,{routeZone:undefined,localOnly:false});
  assert.throws(()=>gate.quote([5],3),/out_of_scope/);
  assert.equal(ctx.balance,85);
});
test('confirmation is required and bound to the approving user',()=>{
  const {ctx,gate,req}=setup();
  for(const patch of [{actor:'viewer'},{confirmed:'true'},{key:null},{confirmed:false}]){
    assert.throws(()=>gate.approve({...req,...patch},1),/approval_required/);
  }
  ctx.canApprove=false;
  assert.throws(()=>gate.approve(req,2),/approval_required/);
  assert.equal(ctx.balance,100);
});
test('double click returns a single reservation, another key cannot reuse this quote',()=>{
  const {ctx,gate,req,q}=setup();
  const batch=gate.approve(req,1);
  assert.equal(gate.approve(req,q.expires),batch);
  assert.throws(()=>gate.approve({...req,key:'other'},2),/already_consumed/);
  assert.equal(ctx.balance,70);
});
test('expired or changed project, price, egress, model, policy or revision requires a new quote',()=>{
  for(const patch of [{project:'p2'},{pointsPerSecond:5},{localOnly:true},{route:'other'},{revision:9},{policyVersion:2}]){
    const {ctx,gate,req}=setup();
    Object.assign(ctx,patch);
    assert.throws(()=>gate.approve(req,2),/requote/);
    assert.equal(ctx.balance,100);
  }
  const {gate,req,q}=setup();
  assert.throws(()=>gate.approve(req,q.expires),/requote/);
});
test('two plans cannot reserve the same remaining credits',()=>{
  const {ctx,gate,req}=setup();
  ctx.balance=45;
  const q2=gate.quote([5,6],1);
  gate.approve(req,2);
  assert.throws(()=>gate.approve({...req,quoteId:q2.id,key:'q2'},3),/budget_exceeded/);
  assert.equal(ctx.balance,15);
});
