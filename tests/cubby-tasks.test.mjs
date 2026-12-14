import test from 'node:test';
import assert from 'node:assert/strict';
import {createCubbyClient} from '../lib/automation/cubby.mjs';
import {linkCubbyTask,syncCubbyTask} from '../lib/automation/cubby-tasks.mjs';

const binding={orgId:'org_a',facilityId:'fac_a',unitId:'unit_a'};
const task={id:'task_a',facilityId:'fac_a',unitId:'unit_a',status:'OPEN',updatedAt:'2026-12-13T12:00:00Z'};
const job={...binding,taskId:task.id,sourceVersion:task.updatedAt};
function fixture({initial=task, sent=false, fail=false, gate='true'}={}){
 const calls=[];
 let current=initial;
 const client=createCubbyClient({apiKey:'fixture',fetcher:async(url,request)=>{
  const body=JSON.parse(request.body);
  if(url.endsWith('/update')){
   calls.push(['update',body]);
   if(fail)throw Error('fixture network failure');
   current={...current,status:'COMPLETED'};
   return Response.json({status:200});
  }
  return Response.json({status:200,data:{tasks:[current]}});
 }});
 const rt={env:{MSL_CUBBY_TASKS_ENABLED:gate,CUBBY_ORGANIZATION_ID:binding.orgId},client,
  store:{async call(op,p){
   calls.push([op,p]);
   if(op==='cubby_task_binding')return binding;
   if(op==='cubby_task_claim')return {...job,sent};
   if(op==='cubby_task_arm')return true;
   return p;
  }}};
 return {rt,calls};
}
test('links an explicitly selected task only after exact facility and unit verification',async()=>{
 const {rt,calls}=fixture();
 const id='00000000-0000-4000-8000-000000000001';
 await linkCubbyTask(rt,id,task.id);
 assert.equal(calls.at(-1)[0],'cubby_task_link');
 const mismatch=fixture({initial:{...task,unitId:'unit_other'}});
 await assert.rejects(linkCubbyTask(mismatch.rt,id,task.id),/binding_changed/);
 assert.equal(mismatch.calls.length,1);
});
test('writes only status and verifies a completed task without re-sending',async()=>{
 const {rt,calls}=fixture();
 assert.equal((await syncCubbyTask(rt)).state,'completed');
 assert.equal((await syncCubbyTask(rt)).state,'completed');
 assert.deepEqual(calls.filter(([op])=>op==='update'),[['update',{taskId:'task_a',status:'COMPLETED'}]]);
});
test('records an ambiguous write and retries verification without a second update',async()=>{
 const first=fixture({fail:true});
 assert.equal((await syncCubbyTask(first.rt)).state,'verify');
 const retry=fixture({sent:true});
 assert.equal((await syncCubbyTask(retry.rt)).state,'verify');
 assert.equal(retry.calls.some(([op])=>op==='update'),false);
});
test('disables access by default and holds newer task versions for review',async()=>{
 const disabled=fixture({gate:'false'});
 assert.equal((await syncCubbyTask(disabled.rt)).state,'disabled');
 assert.deepEqual(disabled.calls,[]);
 const changed=fixture({initial:{...task,updatedAt:'2026-12-14T12:00:00Z'}});
 assert.equal((await syncCubbyTask(changed.rt)).state,'review');
 assert.equal(changed.calls.some(([op])=>op==='update'),false);
});
