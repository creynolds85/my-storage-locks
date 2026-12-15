import test from 'node:test';import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {evaluateNotification,notificationKey,normalizePhone,renderMessage,transitionDelivery} from '../lib/automation/policy.mjs';
import {authorizeCubbyWebhook,authorizeWorker} from '../lib/automation/security.mjs';
import {createCubbyClient,fetchLeaseFacts} from '../lib/automation/cubby.mjs';
import {runTick,drainInbox,drainOutbox,readiness,pollOperationalData} from '../lib/automation/worker.mjs';
import {createTwilioSender,validTwilioRequest} from '../lib/automation/twilio.mjs';
import twilio from 'twilio';
const now=Date.parse('2026-11-05T20:00:00Z');
function fixture(kind='overlock_clearance'){
 return {kind,now,policy:{evaluationStartedAt:'2026-11-05T00:00:00Z',maxAgeSeconds:120},facts:{verified:true,verifiedAt:new Date(now-1000).toISOString(),occurredAt:new Date(now-5000).toISOString(),active:true,facilityId:'facA',unitId:'unitA',leaseId:'leaseA',customerId:'customerA',auctionClear:true,restrictionsClear:true,paymentClear:true,overlockNeeded:false,clearanceTransition:true,rentalCompleted:true,requirementsSatisfied:true,moveInAllowed:true,episodeId:'episodeA'},assignments:[{id:'assignmentA',lockId:'lockA',lockVersion:3,lockStatus:kind==='new_rental'?'vacant':'overlock',type:kind==='new_rental'?'vacant':'overlock',facilityId:'facA',unitId:'unitA',releasedAt:null,assignedAt:'2026-11-04T00:00:00Z'}],recipient:{phone:'+17045550100',customerId:'customerA',verified:true,suppressed:false},consent:{customerId:'customerA',phone:'+17045550100',purpose:'lock_access',proofId:'proofA',valid:true,suppressed:false}};
}
test('qualifying overlock clearance is eligible without an employee session or physical color rule',()=>{const x=fixture();assert.equal(evaluateNotification(x).eligible,true);assert.equal('session' in x,false);assert.equal(x.assignments[0].lockStatus,'overlock')});
test('pending or unsuccessful payment and unresolved restrictions never disclose',()=>{for(const field of ['paymentClear','auctionClear','restrictionsClear']){const x=fixture();x.facts[field]=false;assert.equal(evaluateNotification(x).eligible,false)}const x=fixture();x.facts.overlockNeeded=true;assert.equal(evaluateNotification(x).eligible,false)});
test('completed rental works in business hours and after hours without manager initiation',()=>{for(const at of ['2026-11-05T15:00:00Z','2026-11-06T03:00:00Z']){const x=fixture('new_rental');x.now=Date.parse(at);x.facts.verifiedAt=new Date(x.now-1000).toISOString();x.facts.occurredAt=new Date(x.now-2000).toISOString();assert.equal(evaluateNotification(x).eligible,true)}});
test('reservation, incomplete compliance, future or incomplete rental is blocked',()=>{for(const field of ['rentalCompleted','requirementsSatisfied','moveInAllowed']){const x=fixture('new_rental');x.facts[field]=false;assert.equal(evaluateNotification(x).eligible,false)}});
test('duplicate webhook and polling business notifications have a stable identity',()=>{const x=fixture();const a=evaluateNotification(x);assert.equal(a.key,evaluateNotification(structuredClone(x)).key);assert.equal(a.key,notificationKey(x.kind,'leaseA','assignmentA','episodeA'));assert.equal(a.key,notificationKey(x.kind,'leaseA','assignmentB','episodeA'))});
test('stale, future, unverified and historical facts never disclose',()=>{for(const patch of [{verified:false},{verifiedAt:new Date(now-121000).toISOString()},{verifiedAt:new Date(now+6000).toISOString()},{occurredAt:'2026-10-31T00:00:00Z'}]){const x=fixture();Object.assign(x.facts,patch);assert.equal(evaluateNotification(x).eligible,false)}});
test('missing, ambiguous, auction, unrelated and changed assignments are blocked',()=>{const cases=[[],[...fixture().assignments,...fixture().assignments],[{...fixture().assignments[0],type:'auction'}],[{...fixture().assignments[0],unitId:'other'}],[{...fixture().assignments[0],lockStatus:'available'}]];for(const assignments of cases){const x=fixture();x.assignments=assignments;assert.equal(evaluateNotification(x).eligible,false)}});
test('missing phone, wrong tenant, absent consent, mismatched phone and STOP are blocked',()=>{for(const change of [x=>x.recipient.phone=null,x=>x.recipient.customerId='other',x=>x.consent=null,x=>x.consent.phone='+17045550101',x=>x.recipient.suppressed=true,x=>x.consent.suppressed=true]){const x=fixture();change(x);assert.equal(evaluateNotification(x).eligible,false)}});
test('status callback order cannot regress delivery and records failure explicitly',()=>{assert.equal(transitionDelivery('delivered','sent'),'delivered');assert.equal(transitionDelivery('sent','queued'),'sent');assert.equal(transitionDelivery('submitted','undelivered'),'undelivered');assert.equal(transitionDelivery('failed','queued'),'failed')});
test('templates distinguish flows and require return instructions',()=>{const data={facility:'Fixture Facility',unit:'001A',serial:'00TEST',combination:'TEST-CODE',returnInstructions:'the office drop box'};assert.match(renderMessage('new_rental',data),/rental is ready/);assert.match(renderMessage('overlock_clearance',data),/overlock removal/);assert.match(renderMessage('new_rental',data),/Reply STOP/);assert.throws(()=>renderMessage('new_rental',{...data,returnInstructions:''}));});
test('worker and Cubby event authorization reject missing or forged authentication',()=>{assert.equal(authorizeWorker(new Request('https://example.invalid'),{}),false);const env={CUBBY_WEBHOOK_AUTH_CONFIRMED:'true',CUBBY_WEBHOOK_AUTH_MODE:'hmac-sha256',CUBBY_WEBHOOK_SECRET:'fixture-secret-only'};const stamp=String(now/1000),body='{"leaseId":"fixture"}';const signature=createHmac('sha256',env.CUBBY_WEBHOOK_SECRET).update(stamp+'.'+body).digest('hex');const req=new Request('https://example.invalid',{headers:{'x-cubby-timestamp':stamp,'x-cubby-signature':signature}});assert.equal(authorizeCubbyWebhook(req,body,env,now),true);assert.equal(authorizeCubbyWebhook(req,body+'x',env,now),false);assert.equal(authorizeCubbyWebhook(req,body,env,now+301000),false)});
test('Twilio callback validates actual SDK signatures and expected account',()=>{const env={TWILIO_AUTH_TOKEN:'fixture-auth-only',TWILIO_ACCOUNT_SID:'AC'+'1'.repeat(32)};const params={AccountSid:env.TWILIO_ACCOUNT_SID,MessageSid:'SM'+'2'.repeat(32),MessageStatus:'delivered'};const url='https://mystoragelocks.com/api/integrations/twilio/status?attempt=00000000-0000-0000-0000-000000000001';const signature=twilio.getExpectedTwilioSignature(env.TWILIO_AUTH_TOKEN,url,params);assert.equal(validTwilioRequest(new Request(url,{headers:{'x-twilio-signature':signature}}),params,env),true);assert.equal(validTwilioRequest(new Request(url,{headers:{'x-twilio-signature':signature}}),{...params,MessageStatus:'failed'},env),false)});
test('Cubby client permits only operational reads and redacts API errors',async()=>{let called=0;const client=createCubbyClient({apiKey:'fixture',fetcher:async()=>{called++;return new Response('secret response must not be logged',{status:503})}});await assert.rejects(()=>client.search('locks/attach',{}),/operation_not_allowed/);await assert.rejects(()=>client.search('payments/make',{}),/operation_not_allowed/);assert.equal(called,0);await assert.rejects(()=>client.search('units/search',{}),/cubby_request_failed/)});
test('API outage records a sync failure and never a successful synchronization',async()=>{const calls=[];const rt={env:{CUBBY_ORGANIZATION_ID:'orgA'},client:{search:async()=>{throw Error('down')}},store:{call:async(op,p)=>{calls.push([op,p]);if(op==='sync_claim')return {cursors:{}};if(op==='links')return [{orgId:'orgA',sourceFacilityId:'facA'}];return null}}};const result=await pollOperationalData(rt);assert.equal(result.state,'failed');assert.equal(calls.find(([op])=>op==='sync_finish')[1].ok,false)});
test('one-minute incremental fallback queues missed lease events and does not require login',async()=>{const calls=[],queries=[];const rt={env:{CUBBY_ORGANIZATION_ID:'orgA'},client:{search:async(path,where)=>{queries.push([path,where]);if(path==='units/search')return {units:[{unitId:'unitA',facilityId:'facA',name:'001A'}]};if(path==='leases/search')return {leases:[{leaseId:'leaseA',unitId:'unitA',facilityId:'facA',customerId:'customerA',updatedAt:'2026-11-05T20:00:00Z'}]};return {customers:[]}}},store:{call:async(op,p)=>{calls.push([op,p]);if(op==='sync_claim')return {cursors:{facA:{baseline:true,leaseAfter:'2026-11-05T19:59:00Z',customerAfter:'2026-11-05T19:59:00Z'}}};if(op==='links')return [{orgId:'orgA',sourceFacilityId:'facA'}];return null}}};const result=await pollOperationalData(rt);assert.equal(result.state,'synchronized');assert.ok(queries.find(([p])=>p==='leases/search')[1].updatedAfter);assert.equal(calls.filter(([op])=>op==='inbox_accept').length,1);assert.equal(calls.find(([op])=>op==='sync_finish')[1].ok,true)});
test('initial synchronization establishes a baseline without messaging old rentals',async()=>{const calls=[];const rt={env:{CUBBY_ORGANIZATION_ID:'orgA'},client:{search:async(path)=>path==='facilities/search'?{facilities:[{facilityId:'facA',timeZone:'America/New_York'}]}:path==='units/search'?{units:[{unitId:'unitA',facilityId:'facA',name:'001A',leaseId:'leaseA'}]}:path==='leases/search'?{leases:[{leaseId:'leaseA',unitId:'unitA',facilityId:'facA',customerId:'customerA',updatedAt:'2026-11-01T00:00:00Z',overlockNeeded:true,moveOutDate:null}]}:{customers:[]}},store:{call:async(op,p)=>{calls.push([op,p]);return op==='sync_claim'?{cursors:{}}:op==='links'?[{orgId:'orgA',sourceFacilityId:'facA'}]:null}}};await pollOperationalData(rt);assert.ok(calls.some(([op])=>op==='snapshot_save'));assert.equal(calls.some(([op])=>op==='inbox_accept'),false);assert.equal(calls.some(([op])=>op==='enqueue'),false)});
test('missing configuration creates an alerting heartbeat and cannot fabricate data freshness',async()=>{const calls=[];const result=await runTick({env:{},store:{call:async(op,p)=>{calls.push([op,p])}}});assert.equal(result.state,'configuration_required');assert.equal(calls.some(([op])=>['overlock_reconcile','overlock_review_candidates','outbox_claim','enqueue'].includes(op)),false);assert.equal(calls[0][0],'heartbeat');assert.equal(calls[0][1].ready,false);assert.equal(readiness({}).targetIntervalSeconds,60)});
test('dry-run mode cannot call Twilio or even claim a secret-bearing dispatch',async()=>{const calls=[];const result=await drainOutbox({env:{},store:{call:async(op)=>calls.push(op)},sender:{ready:()=>true,send:async()=>{throw Error('must not send')}}});assert.equal(result.state,'disabled');assert.deepEqual(calls,[]);assert.equal(createTwilioSender({}).ready(),false)});
test('inbox retry preserves delayed work during a temporary API failure',async()=>{const calls=[];const env={CUBBY_API_KEY:'fixture',CUBBY_ORGANIZATION_ID:'orgA',CUBBY_OPERATIONAL_ACCESS_VERIFIED:'true',CUBBY_RATE_LIMIT_VERIFIED:'true'};const rt={env,client:{search:async()=>{throw Error('outage')}},store:{call:async(op,p)=>{calls.push([op,p]);if(op==='baseline_ready')return true;if(op==='inbox_claim')return {id:'job',reference:{leaseId:'leaseA'},eventType:'move_in'};return null}}};await drainInbox(rt,{id:'job',limit:1});const finish=calls.find(([op])=>op==='inbox_finish')[1];assert.equal(finish.ok,false);assert.equal(finish.errorCode,'automation_processing_failed')});
test('normalizes US phone formatting without inventing missing or invalid numbers',()=>{assert.equal(normalizePhone('(704) 555-0100'),'+17045550100');assert.equal(normalizePhone(''),null);assert.equal(normalizePhone('123'),null)});
function operationalClient({paid=true,payment='SUCCEEDED',overlockNeeded=false,moveIn='2026-11-05',requirements='APPROVED',exemptions=[],created='2026-11-05T18:00:00Z'}={}){return {search:async path=>({
 'leases/search':{leases:[{leaseId:'leaseA',facilityId:'facA',unitId:'unitA',customerId:'customerA',createdAt:created,updatedAt:new Date(now-1000).toISOString(),moveInDate:moveIn,moveOutDate:null,paid,overlockNeeded}],compliances:[{leaseId:'leaseA',documents:[{status:requirements}],otherDocuments:[]}]},
 'units/search':{units:[{unitId:'unitA',facilityId:'facA',leaseId:'leaseA',free:false,name:'001A'}]},
 'customers/search':{customers:[{customerId:'customerA',contact:{phone:'+17045550100'},communicationPreferences:{sms:{suppressed:false}}}]},
 'ledgers/search':{ledgers:[{leaseId:'leaseA',balances:{totalDue:0}}]},'payments/search':{payments:[{status:payment,createdAt:new Date(now-2000).toISOString()}]},
 'delinquency-exemptions/search':{delinquencyExemptions:exemptions},'auctions/search':{auctions:[]},'facilities/search':{facilities:[{facilityId:'facA',name:'Fixture Facility',timeZone:'America/New_York'}]}
 })[path]}}
const ref={leaseId:'leaseA',facilityId:'facA',unitId:'unitA',customerId:'customerA'};
test('actual Cubby adapter recognizes clearance while the physical overlock stays attached',async()=>{const record=await fetchLeaseFacts(operationalClient(),ref,{now,contractVerified:true,previous:{facts:{overlockNeeded:true,blockedEpisode:'blockedA'}}});assert.equal(record.kind,'overlock_clearance');assert.equal(record.facts.clearanceTransition,true);assert.equal(record.facts.episodeId,'blockedA');assert.equal(record.facts.paymentClear,true)});
test('polling recognizes a newly created completed rental, without a webhook',async()=>{const record=await fetchLeaseFacts(operationalClient(),ref,{now,contractVerified:true});assert.equal(record.kind,'new_rental');assert.equal(record.facts.rentalCompleted,true);assert.equal(record.facts.occurredAt,'2026-11-05T18:00:00Z')});
test('actual adapter blocks pending payments and incomplete move-in requirements',async()=>{const record=await fetchLeaseFacts(operationalClient({payment:'PENDING',requirements:'SIGNATURE_NEEDED'}),ref,{now,contractVerified:true});assert.equal(record.facts.paymentClear,false);assert.equal(record.facts.requirementsSatisfied,false)});
test('fresh verification retains the original release episode and timestamp',async()=>{const first=await fetchLeaseFacts(operationalClient(),ref,{now,contractVerified:true,previous:{facts:{overlockNeeded:true,blockedEpisode:'blockedA'}}});const second=await fetchLeaseFacts(operationalClient(),ref,{now:now+1000,contractVerified:true,previous:{facts:first.facts}});assert.equal(second.kind,first.kind);assert.equal(second.facts.episodeId,first.facts.episodeId);assert.equal(second.facts.occurredAt,first.facts.occurredAt)});

test('actual adapter requires Cubby paid flag despite a zero ledger and succeeded payment',async()=>{
 for(const paid of [true,false,null]){const record=await fetchLeaseFacts(operationalClient({paid}),ref,{now,contractVerified:true,previous:{facts:{overlockNeeded:true,blockedEpisode:'fixture'}}});assert.equal(record.facts.paymentClear,true);assert.equal(record.facts.restrictionsClear,paid===true);assert.equal(record.facts.releaseAccessReady,paid===true);}
});

test('overlock installation respects the current Cubby exemption and recovery requires clearance',async()=>{
 const optedOut={leaseId:'leaseA',facilityId:'facA',customerId:'customerA',pauseOverlock:true};
 const inspect=(client,previous)=>fetchLeaseFacts(client,ref,{now,contractVerified:true,eventType:'overlock_review',previous});
 assert.equal((await inspect(operationalClient({overlockNeeded:true}))).facts.overlockInstallNeeded,true);
 assert.equal((await inspect(operationalClient({overlockNeeded:true,exemptions:[optedOut]}))).facts.overlockInstallNeeded,false);
 const previous={facts:{overlockNeeded:true,blockedEpisode:'blockedA'}};
 assert.equal((await inspect(operationalClient({exemptions:[optedOut]}),previous)).facts.releaseAccessReady,false);
 assert.equal((await inspect(operationalClient(),previous)).facts.releaseAccessReady,true);
 assert.equal((await inspect(operationalClient({payment:'PENDING'}),previous)).facts.releaseAccessReady,false);
 await assert.rejects(inspect(operationalClient({exemptions:[{...optedOut,facilityId:'wrong'}]}),previous),/exemptions_unverified/);
});

test('move-out preparation requires physical vacancy even when a unit is reserved or unrentable',async()=>{
 const base=operationalClient();
 const read=async (leasePatch, unitPatch)=>fetchLeaseFacts({async search(path){
  const result=await base.search(path);
  if(path==='leases/search')Object.assign(result.leases[0],leasePatch);
  if(path==='units/search')Object.assign(result.units[0],unitPatch);
  return result;
 }},ref,{now,contractVerified:true});
 const free={leaseId:null,free:true,reserved:false,rentability:{rentable:true}};
 assert.equal((await read({moveOutDate:'2026-11-05'},free)).facts.completedMoveOut,true);
 assert.equal((await read({moveOutDate:'2026-11-05'},{...free,reserved:true})).facts.completedMoveOut,true);
 assert.equal((await read({moveOutDate:'2026-11-05'},{...free,rentability:{rentable:false}})).facts.completedMoveOut,true);
 for(const [lease,unit] of [
  [{scheduledMoveOut:{moveOutDate:'2026-11-05'}},free],
  [{moveOutDate:'2026-11-06'},free],
  [{moveOutDate:'2026-11-01'},free],
  [{moveOutDate:'2026-11-05'},{...free,leaseId:'lease_relet'}],
  [{moveOutDate:'2026-11-05'},{...free,overlocked:true}]
 ])assert.equal((await read(lease,unit)).facts.completedMoveOut,false);
});
test('a move-in signal cannot make a reserved unit eligible for disclosure or recovery',async()=>{
 const base=operationalClient();
 const record=await fetchLeaseFacts({async search(path){
  const result=await base.search(path);
  if(path==='units/search')result.units[0].reserved=true;
  return result;
 }},ref,{now,contractVerified:true,eventType:'move_in'});
 assert.equal(record.facts.rentalCompleted,false);
 assert.equal(record.kind,null);
});
