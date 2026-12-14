import {randomUUID} from 'node:crypto';
import {IntegrationError} from './cubby.mjs';

async function readTask(client, reference) {
 const {tasks}=await client.search('tasks/search',{taskId:reference.taskId});
 const task=Array.isArray(tasks)&&tasks.length===1 ? tasks[0] : null;
 if(!task||task.id!==reference.taskId||task.facilityId!==reference.facilityId||task.unitId!==reference.unitId
    ||(task.organizationId&&task.organizationId!==reference.orgId)) {
  throw new IntegrationError('cubby_task_binding_changed');
 }
 return task;
}

export async function linkCubbyTask(rt, issueId, taskId) {
 if(rt.env.MSL_CUBBY_TASKS_ENABLED!=='true')throw new IntegrationError('cubby_tasks_disabled');
 if(!/^[0-9a-f-]{36}$/i.test(issueId)||!/^task_[A-Za-z0-9]+$/.test(taskId)){
  throw new IntegrationError('cubby_task_input_invalid');
 }
 const binding=await rt.store.call('cubby_task_binding',{issueId});
 if(!binding||binding.orgId!==rt.env.CUBBY_ORGANIZATION_ID)throw new IntegrationError('cubby_issue_binding_unverified');
 const task=await readTask(rt.client,{...binding,taskId});
 if(task.status!=='OPEN'||!Number.isFinite(Date.parse(task.updatedAt)))throw new IntegrationError('cubby_task_open_version_required');
 return rt.store.call('cubby_task_link',{...binding,issueId,taskId,sourceVersion:task.updatedAt});
}

export async function syncCubbyTask(rt) {
 if(rt.env.MSL_CUBBY_TASKS_ENABLED!=='true')return {state:'disabled'};
 const owner=randomUUID();
 const job=await rt.store.call('cubby_task_claim',{owner});
 if(!job)return {state:'idle'};
 const finish=(state,error=null)=>rt.store.call('cubby_task_finish',{owner,taskId:job.taskId,state,error});
 try{
  if(job.orgId!==rt.env.CUBBY_ORGANIZATION_ID)return await finish('review','cubby_task_scope_changed');
  const task=await readTask(rt.client,job);
  if(task.status==='COMPLETED')return await finish('completed');
  if(task.status!=='OPEN'||task.updatedAt!==job.sourceVersion)return await finish('review','cubby_task_version_changed');
  // An interrupted write has unknown outcome. Read it again, but never re-send it blindly.
  if(job.sent)return await finish('verify','cubby_task_completion_unconfirmed');
  if(!await rt.store.call('cubby_task_arm',{owner,taskId:job.taskId}))return {state:'superseded'};
  try{await rt.client.completeTask(job.taskId);}
  catch(error){
   if(['cubby_task_update_rejected','cubby_rate_limited'].includes(error?.code)){
    return await finish('retry',error.code);
   }
   return await finish('verify','cubby_task_completion_unconfirmed');
  }
  const verified=await readTask(rt.client,job);
  return verified.status==='COMPLETED' ? await finish('completed') : await finish('verify','cubby_task_completion_unconfirmed');
 }catch(error){
  const code=error instanceof IntegrationError ? error.code : 'cubby_task_check_failed';
  return await finish(code==='cubby_task_binding_changed'?'review':'retry_read',code);
 }
}
