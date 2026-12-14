"use client";
import {useCallback,useEffect,useRef,useState,FormEvent,useId,cloneElement,ReactElement} from "react";
import {LockKeyhole,Search,LayoutDashboard,List,Settings,Plus,Download,Upload,ArrowLeft,Eye,EyeOff,Copy,Check,LogOut,ChevronRight,ArrowUpRight,Building2,PackageOpen,X,Menu,ShieldCheck,KeyRound,ClipboardCheck,ArrowDown,ArrowUp} from "lucide-react";
import {inventoryCategories,inventoryFilters,filterLabel,categoryCount,readInventoryRoute,inventoryRouteUrl} from "@/lib/inventory-filters.mjs";
import CombinationChange from "@/components/combination-change";
import {createManagerSessionMonitor,attachManagerActivity,clearManagerAuthStorage,SESSION_EXPIRED_MESSAGE} from "@/lib/manager-session.mjs";
import {MANAGER_LOGIN_PATH,MANAGER_DASHBOARD_PATH} from "@/lib/manager-routing.mjs";
import {consumeManagerAuthCallback} from '@/lib/manager-auth.mjs';
import {employeeError} from "@/lib/lock-edit.mjs";
import DashboardLockSearch from "@/components/dashboard-lock-search";
import {fetchInventory,effectiveInventorySort,inventorySortFields,inventorySortOptions,inventorySortKey,inventorySortOption,inventorySortDirection,toggleInventorySort} from "@/lib/inventory-query.mjs";
import OperationsPanel from "@/components/operations-panel";
import Walkthrough from "@/components/walkthrough";
import CubbyComboExport from "@/components/cubby-combo-export";
import InventoryReconciliation from "@/components/inventory-reconciliation";
import Papa from "papaparse";import {db} from "@/lib/supabase";import {statuses,safeCell,validateImport,physicalColors,recordedPhysicalColor} from "@/lib/csv.mjs";
type Facility={id:string;name:string;identifier:string;address:string|null;active:boolean};
type Profile={id:string;email:string;name:string;role:string;active:boolean};
type Lock={id:string;serial:string;color:string;facility_id:string;status:string;unit:string|null;notes:string;version:number};
type Account={account_id?:string;email:string;name:string;role:string;active:boolean;facility_ids:string[];registered:boolean;setup_complete?:boolean;invitation_state?:string;invitation_sent_at?:string|null};
const statusNames=statuses as Record<string,string>;
function PhysicalColor({value}:{value:string}){
 const color=recordedPhysicalColor(value);
 return <span className="physical-color"><i aria-hidden="true" className={color?.toLowerCase()||"unknown"}/>{color||"Not recorded"}</span>;
}
const inventoryStatusNames: Record<string,string> = {
  overlock: "Overlocked",
  vacant: "Vacant",
  auction: "Auction",
  missing: "Missing",
  unclassified: "Unclassified",
};
function Badge({status,compact=false}:{status:string;compact?:boolean}){
  const label=statusNames[status]||status;
  return <span className={"badge "+status} title={compact?label:undefined}>
    <i aria-hidden="true"/>{(compact&&inventoryStatusNames[status])||label}
  </span>;
}
function Field({label,children}:{label:string;children:React.ReactNode}){const id=useId();return <div className="field"><label htmlFor={id}>{label}</label>{cloneElement(children as ReactElement<{id?:string}>,{id})}</div>}
function initialForm(f=""){return {serial:"",combination:"",color:"",facility_id:f,notes:""}}

function LockCombination({lock,busy,read,onCopied}:{lock:Lock;busy:boolean;read:(lid:string,signal:AbortSignal)=>Promise<string|null>;onCopied:()=>void}){
 const masked=lock.status==="overlock"||lock.status==="auction";
 const [value,setValue]=useState<string|null>(null);
 const [revealed,setRevealed]=useState(false);
 const [pending,setPending]=useState(!masked);
 const [error,setError]=useState("");
 const request=useRef<AbortController|null>(null);
 const load=useCallback(async()=>{
  if(request.current)return;
  const controller=new AbortController();
  request.current=controller;
  setPending(true);
  setError("");
  try{
   const code=await read(lock.id,controller.signal);
   if(!controller.signal.aborted)setValue(code);
   return controller.signal.aborted?undefined:code;
  }catch{
   if(!controller.signal.aborted)setError("Unable to load combination. Try again.");
  }finally{
   if(request.current===controller){request.current=null;setPending(false);}
  }
 },[lock.id,read]);
 useEffect(()=>{
  if(!masked)void load();
  return ()=>{request.current?.abort();request.current=null;};
 },[load,masked]);
 async function show(){
  if(value!==null||await load()!==undefined)setRevealed(true);
 }
 async function copy(){
  const code=value??await load();
  if(code==null)return;
  try{await navigator.clipboard.writeText(code);onCopied();}
  catch{setError("Unable to copy the combination.");}
 }
 const hidden=masked&&!revealed;
 return <section className="combination-card">
  <span className="eyebrow">Combination</span>
  <div className={"combination"+(hidden?" is-hidden":"")} aria-busy={pending||undefined}>
   {hidden?"* * * *":pending?"Loading…":value??(error?"Unavailable":"Not recorded")}
  </div>
  {error&&<p className="muted" role="status">{error}</p>}
  <div>
   {masked&&<button type="button" className="secondary" disabled={busy||pending} onClick={()=>revealed?setRevealed(false):show()}>{revealed?<EyeOff size={17}/>:<Eye size={17}/>} {revealed?"Hide":"Show"}</button>}
   {!masked&&error&&value===null&&<button type="button" className="secondary" disabled={busy||pending} onClick={load}>Retry</button>}
   <button type="button" className="secondary" disabled={busy||pending||(!masked&&value===null)} onClick={copy}><Copy size={17}/>Copy combination</button>
  </div>
 </section>;
}

export default function LockManager({loginMessage}:{loginMessage:string}){
const [visitLoginMessage]=useState(loginMessage);
const [loginHeadline,...loginDetails]=visitLoginMessage.split('\n\n');
const [client]=useState(()=>db());const [ready,setReady]=useState(false);const [profile,setProfile]=useState<Profile|null>(null);const [facilities,setFacilities]=useState<Facility[]>([]);const [scope,setScope]=useState("");const [view,setView]=useState("dashboard");const [query,setQuery]=useState("");const [filter,setFilter]=useState("");const [sort,setSort]=useState("default");const [locks,setLocks]=useState<Lock[]>([]);const [total,setTotal]=useState(0);const [counts,setCounts]=useState<Record<string,number>>({});const [selected,setSelected]=useState<Lock|null>(null);const [hasAssignment,setHasAssignment]=useState<boolean|null>(null);const [panel,setPanel]=useState("");const [form,setForm]=useState(initialForm());const [assignmentType,setAssignmentType]=useState("overlock");const [unit,setUnit]=useState("");const [busy,setBusy]=useState(false);const [loading,setLoading]=useState(false);const [message,setMessage]=useState("");const [error,setError]=useState("");const [authMode,setAuthMode]=useState("login");const [email,setEmail]=useState("");const [password,setPassword]=useState("");const [newPassword,setNewPassword]=useState("");const [accounts,setAccounts]=useState<Account[]>([]);const [account,setAccount]=useState<Account>({email:"",name:"",role:"employee",active:true,facility_ids:[],registered:false});const [facility,setFacility]=useState({id:"",name:"",identifier:"",address:"",active:true});const [importData,setImportData]=useState<any>(null);const [includeCombos,setIncludeCombos]=useState(false);const [revision,setRevision]=useState(0);const request=useRef(0);const detailRequest=useRef(0);const fileInput=useRef<HTMLInputElement>(null);const panelRef=useRef<HTMLDivElement>(null);
const passwordSetup=useRef(false);
const sessionStatus=useRef<any>(null),sessionMonitor=useRef<any>(null),sessionEnded=useRef(false),authGeneration=useRef(0);
function clearManagerData(){sessionStatus.current=null;authGeneration.current++;request.current++;detailRequest.current++;setProfile(null);setSelected(null);setLocks([]);setFacilities([]);setCounts({});setAccounts([]);setAccountEmailAvailable(false);setTotal(0);setScope("");setQuery("");setPanel("");setForm(initialForm());setUnit("");setImportData(null);setIncludeCombos(false);setAccount({email:"",name:"",role:"employee",active:true,facility_ids:[],registered:false});setFacility({id:"",name:"",identifier:"",address:"",active:true});setAssignmentContext(null);setHasAssignment(null);setEmail("");setPassword("");setNewPassword("");setBusy(false);setLoading(false);if(fileInput.current)fileInput.current.value="";}
async function endManagerSession(expired=true){if(sessionEnded.current)return;sessionEnded.current=true;sessionMonitor.current?.stop();clearManagerData();setError(expired?SESSION_EXPIRED_MESSAGE:"");setMessage("");setReady(true);
 try{await Promise.race([client.auth.signOut({scope:expired?"local":"global"}),new Promise(resolve=>setTimeout(resolve,1500))])}catch{}finally{clearManagerAuthStorage(process.env.NEXT_PUBLIC_SUPABASE_URL!,document,localStorage);window.location.replace(MANAGER_LOGIN_PATH+(expired?"?expired=1":""))}}
useEffect(()=>{if(!profile)return;const monitor=createManagerSessionMonitor({initial:sessionStatus.current,verify:async(activity:boolean)=>{const {data,error}=await client.rpc('manager_session',{activity});if(error)throw error;return data},onExpired:()=>{void endManagerSession(true)}});sessionMonitor.current=monitor;return attachManagerActivity(monitor,{document,window})},[profile?.id,client]);
const [accountEmailAvailable,setAccountEmailAvailable]=useState(false);
const deletingAccount=useRef(false);
const [assignmentContext,setAssignmentContext]=useState<{facility:string;unit:string;type:string}|null>(null);
function beginWalkthroughAssignment(facility:string,unit:string,type:string){setAssignmentContext({facility,unit,type});navigate("inventory","available",facility);}
const listingSort=effectiveInventorySort(sort,scope,facilities.length);
const sortOption=inventorySortOption(sort);
const sortDirection=inventorySortDirection(sort,sortOption.field)||"ascending";
const admin=profile?.role==="admin";const activeFacility=facilities.find(f=>f.id===scope);const facilityName=(id:string|null)=>facilities.find(f=>f.id===id)?.name||"Company";
function fail(e:any){setError(employeeError(e));setMessage("")}
function success(s:string){setMessage(s);setError("")}
const rpc=useCallback(async(name:string,args:any={},signal?:AbortSignal)=>{
 const run=authGeneration.current,request=client.rpc(name,args);
 const {data,error}=await (signal?request.abortSignal(signal):request);
 if(sessionEnded.current||run!==authGeneration.current)throw Error("session_ended");
 if(error)throw error;
 return data;
},[client]);
const readReconciliation=useCallback((signal:AbortSignal)=>rpc("lock_inventory_reconciliation",{},signal),[rpc]);
const readCombination=useCallback((lid:string,signal:AbortSignal)=>rpc("reveal_combination",{lid},signal),[rpc]);
async function initialize(){
const run=authGeneration.current;
const {data:{user},error}=await client.auth.getUser();if(run!==authGeneration.current)return;if(error||!user){setProfile(null);if(new URLSearchParams(window.location.search).get("expired")==="1")setError(SESSION_EXPIRED_MESSAGE);window.history.replaceState(null,"",MANAGER_LOGIN_PATH+window.location.search+window.location.hash);setReady(true);return}
const session=await client.rpc('manager_session',{activity:false}).abortSignal(AbortSignal.timeout(5000));if(run!==authGeneration.current)return;
if(session.error||!session.data?.active){await endManagerSession(true);return}sessionStatus.current=session.data;
if(passwordSetup.current){setEmail(user.email||"");setAuthMode("password")}
const {data:p}=await client.from("profiles").select("id,email,name,role,active").eq("id",user.id).maybeSingle();
if(!p){setProfile(null);setReady(true);setError("Your account is not active. Ask your administrator to authorize your email.");return}
const {data:f,error:fe}=await client.from("facilities").select("id,name,identifier,address,active").order("name");
if(run!==authGeneration.current)return;if(fe){fail(fe);setReady(true);return}setProfile(p);setFacilities(f||[]);
const saved=localStorage.getItem("lock-manager-facility-"+user.id)||"";
const route=readInventoryRoute(window.location.search,p.role,f||[],saved);setScope(route.scope);setView(route.view);setFilter(route.filter);
window.history.replaceState(null,"",inventoryRouteUrl(new URL(MANAGER_DASHBOARD_PATH+window.location.search+window.location.hash,window.location.origin).href,route));
setReady(true)}
useEffect(()=>{const {data:{subscription}}=client.auth.onAuthStateChange((event:string)=>{if(event==="SIGNED_OUT"){const expired=!!sessionStatus.current;clearManagerData();if(!sessionEnded.current)window.location.replace(MANAGER_LOGIN_PATH+(expired?"?expired=1":""))}if(event==="PASSWORD_RECOVERY"){passwordSetup.current=true;setAuthMode("password")}});void(async()=>{try{const callback=await consumeManagerAuthCallback(client,window.location.href,(url:string)=>window.history.replaceState(null,"",url));if(callback.setup){passwordSetup.current=true;setAuthMode("password")}await initialize()}catch(e){fail(e);setReady(true)}})();return ()=>subscription.unsubscribe()},[client]);
function navigate(nextView:string,nextFilter=filter,nextScope=scope){
const route=readInventoryRoute(new URLSearchParams({view:nextView,status:nextFilter,facility:nextScope}).toString(),profile?.role,facilities,scope);
const url=inventoryRouteUrl(new URL(MANAGER_DASHBOARD_PATH+window.location.search+window.location.hash,window.location.origin).href,route);
if(url!==window.location.pathname+window.location.search+window.location.hash)window.history.pushState(null,"",url);
setView(route.view);setFilter(route.filter);setScope(route.scope);setQuery("");setSelected(null);setPanel("");setError("");
}
useEffect(()=>{if(profile)localStorage.setItem("lock-manager-facility-"+profile.id,scope)},[scope,profile?.id]);
useEffect(()=>{if(!profile)return;const restore=()=>{
const route=readInventoryRoute(window.location.search,profile.role,facilities,scope);
setView(route.view);setFilter(route.filter);setScope(route.scope);setQuery("");setSelected(null);setPanel("");
window.history.replaceState(null,"",inventoryRouteUrl(new URL(MANAGER_DASHBOARD_PATH+window.location.search+window.location.hash,window.location.origin).href,route));
};window.addEventListener("popstate",restore);return ()=>window.removeEventListener("popstate",restore)},[profile?.id,profile?.role,facilities,scope]);
useEffect(()=>{if(profile&&view==="admin"&&admin)loadAccounts()},[view,profile?.id]);
useEffect(()=>{const n=++request.current;const controller=new AbortController();
if(!profile||!scope||view!=="inventory"){setLocks([]);setTotal(0);setLoading(false);return ()=>controller.abort();}
setLoading(true);
fetchInventory(client,{scope,query,filter,sort:listingSort,limit:100,signal:controller.signal}).then(data=>{if(n===request.current&&!controller.signal.aborted){setLocks(data.items);setTotal(data.total);setLoading(false);}}).catch(e=>{if(n===request.current&&!controller.signal.aborted){fail(e);setLoading(false);}});
return ()=>controller.abort();},[scope,query,filter,listingSort,profile?.id,revision,view,client]);
async function loadMore(){if(loading)return;const n=request.current;setLoading(true);try{const data=await fetchInventory(client,{scope,query,filter,sort:listingSort,offset:locks.length,limit:100});if(n===request.current){setLocks(current=>[...current,...data.items]);setTotal(data.total);}}catch(e){if(n===request.current)fail(e)}finally{if(n===request.current)setLoading(false)}}
useEffect(()=>{if(!profile||!scope)return;let cancelled=false;(async()=>{try{const result=await rpc("inventory_counts",{fid:scope==="all"?null:scope});if(!cancelled)setCounts(result)}catch(e){if(!cancelled)fail(e)}})();return ()=>{cancelled=true}},[scope,profile?.id,revision]);
useEffect(()=>{if(panel||selected){panelRef.current?.focus();const previous=document.activeElement as HTMLElement;const key=(e:KeyboardEvent)=>{if(e.key==="Escape"){closePanel()}if(e.key==="Tab"){const els=panelRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href]');if(!els?.length)return;const first=els[0],last=els[els.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}}};document.addEventListener("keydown",key);return ()=>{document.removeEventListener("keydown",key);previous?.focus()}}},[panel,selected?.id]);
async function authenticate(e:FormEvent){e.preventDefault();setBusy(true);setError("");try{
if(authMode==="password"){const {error}=await client.auth.updateUser({password:newPassword});if(error)throw error;passwordSetup.current=false;setAuthMode("login");setNewPassword("");success("Password updated. You can sign in.");await initialize()}
else if(authMode==="signup"){const {error}=await client.auth.signUp({email:email.trim(),password,options:{emailRedirectTo:window.location.origin+MANAGER_LOGIN_PATH}});if(error)throw error;success("Check your email to confirm your account, then return here to sign in.");setAuthMode("login");setPassword("")}
else if(authMode==="reset"){const {error}=await client.auth.resetPasswordForEmail(email.trim(),{redirectTo:window.location.origin+MANAGER_LOGIN_PATH});if(error)throw error;success("If the account exists, a password reset email has been sent.")}
else{const {error}=await client.auth.signInWithPassword({email:email.trim(),password});if(error)throw error;setPassword("");sessionEnded.current=false;await initialize()}
}catch(e){fail(e)}finally{setBusy(false)}}
async function signOut(){await endManagerSession(false)}
function closePanel(){if(busy)return;setPanel("");setSelected(null);setImportData(null);setError("")}
async function openLock(l:Lock){const n=++detailRequest.current;setHasAssignment(null);setSelected(l);setUnit(assignmentContext&&assignmentContext.facility===l.facility_id?assignmentContext.unit:"");if(assignmentContext&&assignmentContext.facility===l.facility_id)setAssignmentType(assignmentContext.type);setPanel("");setError("");try{const active=await rpc("has_current_assignment",{lid:l.id});if(n===detailRequest.current)setHasAssignment(active===true)}catch(e){if(n===detailRequest.current)fail(e)}}
async function mutate(payload:any,label:string){setBusy(true);try{await rpc("mutate_lock",{p:payload});success(label);setRevision(v=>v+1);closeAfterSave()}catch(e){fail(e)}finally{setBusy(false)}}
function closeAfterSave(){setAssignmentContext(null);setPanel("");setSelected(null)}
function editLock(){if(!selected)return;setForm({serial:selected.serial,combination:"",color:recordedPhysicalColor(selected.color)||"",facility_id:selected.facility_id,notes:selected.notes});setPanel("edit")}
function addLock(){setSelected(null);setForm(initialForm(scope==="all"?facilities.find(f=>f.active)?.id||"":scope));setPanel("add");setError("")}
async function saveLock(e:FormEvent){e.preventDefault();await mutate(panel==="edit"&&selected?{action:"edit",id:selected.id,version:selected.version,...(form.color?{color:form.color}:{}),notes:form.notes}:{...form,color:form.color||undefined,action:"create"},panel==="edit"?"Lock updated successfully.":"Lock added")}
async function loadAccounts(){
 try{
  const [nextAccounts,emailAvailable]=await Promise.all([
   rpc("list_accounts"),rpc("account_email_available").catch(()=>false)
  ]);
  setAccounts(nextAccounts);
  setAccountEmailAvailable(emailAvailable===true);
 }catch(e){fail(e)}
}
function openAdmin(){navigate("admin")}
async function saveFacility(e:FormEvent){e.preventDefault();setBusy(true);try{await rpc("admin_action",{p:{action:"facility",...facility}});await initialize();setPanel("");success("Facility saved");setRevision(v=>v+1)}catch(e){fail(e)}finally{setBusy(false)}}
async function requestAccountEmail(recipient:string){
 const {data:{session}}=await client.auth.getSession();
 let response:Response;try{response=await fetch(process.env.NEXT_PUBLIC_SUPABASE_URL+"/functions/v1/invite-employee",{method:"POST",headers:{"Content-Type":"application/json",apikey:process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,Authorization:"Bearer "+(session?.access_token||"")},body:JSON.stringify({email:recipient}),signal:AbortSignal.timeout(15000)})}catch{throw Error("The email outcome is uncertain. Check the inbox before retrying.")}
 const result=await response.json().catch(()=>({}));if(!response.ok||!result.ok)throw Error(result.error||"The email could not be sent. Access is saved.");return result.message as string;
}
async function resendAccountEmail(){setBusy(true);setError("");setMessage("");try{success(await requestAccountEmail(account.email));await loadAccounts()}catch(e:any){setError(e.message||"The email could not be sent.")}finally{setBusy(false)}}
async function resendConfirmation(){if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())){setError("Enter your authorized email address above first.");return}setBusy(true);try{const {error}=await client.auth.resend({type:"signup",email:email.trim(),options:{emailRedirectTo:window.location.origin+MANAGER_LOGIN_PATH}});if(error)throw error;success("If this account is awaiting confirmation, a new email has been sent. Check Junk or Spam and use the newest link.")}catch(e){fail(e)}finally{setBusy(false)}}
const existingAccount=accounts.find(a=>a.email===account.email.trim().toLowerCase());
const sendOnSave=accountEmailAvailable&&account.active&&!existingAccount;
const canDeleteAccount=admin&&existingAccount?.account_id&&existingAccount.email!==profile?.email.toLowerCase();
async function saveAccount(e:FormEvent){
 e.preventDefault();setBusy(true);
 try{
  await rpc("admin_action",{p:{action:"user",email:account.email,name:account.name,role:account.role,active:account.active,facility_ids:account.facility_ids}});
  await loadAccounts();await initialize();
  if(sendOnSave){
   try{
    success("Account access saved. "+await requestAccountEmail(account.email));setPanel("");await loadAccounts();
   }catch(e:any){setMessage("");setError("Account access saved. "+e.message)}
  }else{setPanel("");success("Account access saved.")}
 }catch(e){fail(e)}finally{setBusy(false)}
}
async function deleteAccount(){
 const targetId=existingAccount?.account_id;
 if(!canDeleteAccount||!targetId||deletingAccount.current)return;
 deletingAccount.current=true;setBusy(true);setError("");setMessage("");
 try{
  if(await rpc("delete_team_account",{target_account_id:targetId})!==true)throw Error("delete_failed");
  setAccounts(previous=>previous.filter(a=>a.account_id!==targetId));
  setPanel("");
  success("Account deleted. Its inspection and audit history is still available.");
  await loadAccounts();
 }catch(e:any){
  const safeCodes=["P0001","P0002"];
  setError(safeCodes.includes(e?.code)?e.message:"Unable to delete this account. Refresh Team access and try again.");
 }finally{deletingAccount.current=false;setBusy(false)}
}
async function allInventory(){const all:Lock[]=[];for(let offset=0;;offset+=250){const data=await fetchInventory(client,{scope,query,filter,sort:listingSort,offset,limit:250});all.push(...data.items);if(all.length>=data.total||data.items.length<250)return all}}

function download(name:string,content:string){const u=URL.createObjectURL(new Blob([content],{type:"text/csv;charset=utf-8;"}));const a=document.createElement("a");a.href=u;a.download=name;a.click();URL.revokeObjectURL(u)}
async function exportCsv(){setBusy(true);try{const all=await allInventory();const rows=[];for(const l of all){const row:any={serial:l.serial,color:l.color,status:l.status,unit:l.unit||"",facility:facilities.find(f=>f.id===l.facility_id)?.identifier||"",notes:l.notes};if(includeCombos)row.combination=await rpc("reveal_combination",{lid:l.id});rows.push(Object.fromEntries(Object.entries(row).map(([k,v])=>[k,safeCell(v)])))}download("lock-inventory.csv",Papa.unparse(rows));success("Export downloaded");setPanel("")}catch(e){fail(e)}finally{setBusy(false)}}
async function readCsv(file:File){if(file.size>2_000_000){fail(new Error("Choose a CSV smaller than 2 MB."));return}setBusy(true);try{const parsed=Papa.parse<Record<string,string>>(await file.text(),{header:true,skipEmptyLines:"greedy",transformHeader:s=>s.trim().toLowerCase()});if(parsed.errors.length)throw new Error("The CSV could not be read. Check its column headings and quoting.");const checked=validateImport(parsed.data,facilities);if(!checked.errors.length){const {data,error}=await client.rpc("validate_import",{rows:checked.valid});if(error)throw error;checked.errors.push(...(data||[]))}setImportData(checked)}catch(e){fail(e)}finally{setBusy(false)}}
async function commitImport(){setBusy(true);try{const n=await rpc("import_locks",{rows:importData.valid});setImportData(null);setPanel("");setRevision(v=>v+1);success(n+" locks imported. Existing records were preserved.")}catch(e){fail(e)}finally{setBusy(false)}}
const nav=[{id:"dashboard",label:"Dashboard",icon:LayoutDashboard},{id:"inventory",label:"Lock inventory",icon:List},{id:"walkthrough",label:"Walk-Through",icon:ClipboardCheck},...(admin?[{id:"admin",label:"Administration",icon:Settings}]:[])];
if(!ready)return <main className="boot"><LockKeyhole size={30}/><p>Opening Lock Manager…</p></main>;
const alert=<>{error&&<div className="notice error" role="alert">{error}<button aria-label="Dismiss error" onClick={()=>setError("")}><X size={16}/></button></div>}{message&&<div className="notice success" role="status"><Check size={18}/>{message}<button aria-label="Dismiss message" onClick={()=>setMessage("")}><X size={16}/></button></div>}</>;
if(!profile||authMode==="password")return <main className="auth-page"><section className="auth-intro"><div className="brand"><img src="/brand/padlock.svg" alt="" width="35" height="43"/>Lock Manager</div><div className="auth-message"><h1 className={"daily-login-message"+(loginDetails.length?" with-detail":"")}>{loginHeadline}</h1>{loginDetails.map(detail=><p className="login-message-detail" key={detail}>{detail}</p>)}<p>Keep your property moving.</p></div></section><section className="auth-main"><div className="auth-card"><img className="auth-logo" src="/brand/logo-horizontal.png" alt="My Storage Locks" width="1450" height="474" fetchPriority="high"/><h2>{authMode==="signup"?"Set up your account":authMode==="reset"?"Reset your password":authMode==="password"?"Choose a new password":"Welcome back"}</h2><p>{authMode==="signup"?"Use the email authorized by your administrator.":"Your facility’s locks, one sign-in away."}</p>{alert}<form onSubmit={authenticate}>{authMode!=="password"&&<Field label="Work email"><input type="email" required autoComplete="email" value={email} onChange={e=>setEmail(e.target.value)}/></Field>}{authMode!=="reset"&&<Field label={authMode==="password"?"New password":"Password"}><input type="password" minLength={authMode==="login"?1:8} required autoComplete={authMode==="login"?"current-password":"new-password"} value={authMode==="password"?newPassword:password} onChange={e=>authMode==="password"?setNewPassword(e.target.value):setPassword(e.target.value)}/></Field>}<button className="primary wide" disabled={busy}>{busy?"Please wait…":authMode==="signup"?"Create account":authMode==="reset"?"Send reset email":authMode==="password"?"Save password":"Sign in"}<ArrowUpRight size={18}/></button></form>{authMode!=="password"&&<div className="auth-links"><button onClick={()=>{setAuthMode(authMode==="login"?"signup":"login");setError("");setPassword("")}}>{authMode==="login"?"Set up an account":"Back to sign in"}</button>{authMode==="login"&&<><button onClick={()=>setAuthMode("reset")}>Forgot password?</button><button disabled={busy} onClick={resendConfirmation}>Resend confirmation email</button></>}</div>}<a className="tenant-entry-link" href="/get-combination">Need your lock combination?</a><footer><ShieldCheck size={15}/> Secure access to your authorized facilities</footer></div></section></main>;
return <div className="app-shell"><aside className="sidebar"><a className="brand" href="/dashboard" aria-label="Lock Manager dashboard"><img className="sidebar-logo" src="/brand/logo-horizontal.png" alt="My Storage Locks" width="1450" height="474"/></a><div className="workspace-label">WORKSPACE</div><nav>{nav.map(n=><button key={n.id} className={view===n.id?"nav-item active":"nav-item"} aria-current={view===n.id?"page":undefined} onClick={()=>{setSelected(null);setError("");n.id==="admin"?openAdmin():navigate(n.id)}}><n.icon size={19}/><span>{n.label}</span>{view===n.id&&<i/>}</button>)}</nav><div className="sidebar-bottom"><div className="avatar">{profile.name.split(" ").map(s=>s[0]).slice(0,2).join("")}</div><div><strong>{profile.name}</strong><small>{admin?"Administrator":"Facility employee"}</small></div><button aria-label="Sign out" disabled={busy} onClick={signOut}><LogOut size={18}/></button></div></aside><div className="workspace"><header className="topbar"><a className="mobile-brand" href="/dashboard" aria-label="Lock Manager dashboard"><img src="/brand/padlock.svg" alt="My Storage Locks" width="33" height="39"/></a><div className="breadcrumb">Workspace <ChevronRight size={14}/><strong>{nav.find(n=>n.id===view)?.label}</strong></div><div className="facility-select"><Building2 size={17}/><select aria-label="Selected facility" value={scope} onChange={e=>navigate(view,"",e.target.value)}>{(admin||facilities.length>1)&&<option value="all">All facilities</option>}{facilities.map(f=><option key={f.id} value={f.id}>{f.name}{!f.active?" (inactive)":""}</option>)}{!facilities.length&&!admin&&<option value="">No facilities assigned</option>}</select></div></header><main className="main-content">{alert}<div className="page-heading"><div><span className="eyebrow">{view==="dashboard"?"PROPERTY OPERATIONS":view==="inventory"?"YOUR PHYSICAL INVENTORY":view==="walkthrough"?"WEEKLY PROPERTY INSPECTION":"WORKSPACE SETTINGS"}</span><h1>{view==="dashboard"?"Your locks, at a glance.":view==="inventory"?"Lock inventory":view==="walkthrough"?"Walk-Through":"Administration"}</h1><p>{scope==="all"?(admin?"A company-wide view across all facilities.":"A view across your authorized facilities."):activeFacility?.name||"Your authorized facilities appear here."}</p></div>{view==="inventory"&&<button className="primary" disabled={!facilities.some(f=>f.active)} onClick={addLock}><Plus size={18}/>Add lock</button>}</div>
{view==="dashboard"&&<><DashboardLockSearch client={client} scope={scope} sort={listingSort} query={query} revision={revision} onQuery={setQuery} onSelect={openLock}/><section className="stats-grid" aria-label="Inventory status shortcuts">{inventoryCategories.map(category=><button key={category.id} className={"stat "+(category.id||"total")} style={{"--summary-accent":category.color} as React.CSSProperties} onClick={()=>navigate("inventory",category.id)} aria-label={"View "+(category.cardLabel||category.label)+": "+categoryCount(counts,category.id)}><span>{category.cardLabel||category.label}</span><strong>{categoryCount(counts,category.id)}</strong><small>{!category.id?(scope==="all"?facilities.length+" facilities":"In this facility"):category.id==="available"?"Ready to use":category.id==="unavailable"?"Unavailable inventory":category.id==="other"?"Additional statuses":"Currently assigned"}</small></button>)}</section></>}
{view==="dashboard"&&<OperationsPanel client={client} scope={scope} onAssign={beginWalkthroughAssignment} onRecovered={()=>setRevision(v=>v+1)}/>}
{view==="walkthrough"&&<Walkthrough key={profile.id+scope} client={client} scope={scope} facilities={facilities} admin={admin} onAssign={beginWalkthroughAssignment}/>}
{view==="inventory"&&assignmentContext&&assignmentContext.facility===scope&&<div className="notice">Choose the physical lock you have in hand for Unit {assignmentContext.unit}. Its assignment form will be prefilled; you must confirm it.<button className="secondary" onClick={()=>setAssignmentContext(null)}>Cancel</button></div>}
{view==="inventory"&&<section className="inventory-section"><div className="section-heading"><div><h2>{query?"Search results":filter?filterLabel(filter):"Lock inventory"}<span className="count-chip">{total}</span></h2></div><div className="section-actions"><button className="secondary" aria-label="Import" onClick={()=>{setImportData(null);setPanel("import")}}><Upload size={16}/><span>Import</span></button><button className="secondary" aria-label="Export" onClick={()=>{setIncludeCombos(false);setPanel("export")}}><Download size={16}/><span>Export</span></button></div></div><div className="inventory-toolbar">{view==="inventory"&&<div className="search-input compact"><Search size={18}/><input aria-label="Search lock serial number" placeholder="Search serial number…" autoComplete="off" value={query} onChange={e=>setQuery(e.target.value)}/></div>}<div className={"status-filter "+(filter||"total")}><i aria-hidden="true"/><select aria-label="Filter status" value={filter} onChange={e=>navigate(view,e.target.value)}>{inventoryFilters.map(c=><option value={c.id} key={c.id}>{c.label}</option>)}</select></div><div className="inventory-sort-controls">
  <label className="inventory-sort-field">
    <span>Sort by</span>
    <select value={sortOption.field} onChange={e=>setSort(inventorySortKey(e.target.value,sortDirection))}>
      {inventorySortOptions.map(option=><option key={option.field} value={option.field}>{option.label}</option>)}
    </select>
  </label>
  <div className="inventory-sort-direction">
    <span>Direction</span>
    <div className="inventory-sort-segment" role="group" aria-label="Sort direction">
      <button type="button" aria-label="Ascending" title="Ascending" aria-pressed={sortDirection==="ascending"} onClick={()=>setSort(inventorySortKey(sortOption.field,"ascending"))}><ArrowUp size={17} aria-hidden="true"/></button>
      <button type="button" aria-label="Descending" title="Descending" aria-pressed={sortDirection==="descending"} onClick={()=>setSort(inventorySortKey(sortOption.field,"descending"))}><ArrowDown size={17} aria-hidden="true"/></button>
    </div>
  </div>
</div>{loading&&<span className="muted" role="status">Updating…</span>}</div>{filter&&<div className={"active-filter "+filter} role="status"><i aria-hidden="true"/><span>Showing: <strong>{filterLabel(filter)}</strong></span><button className="secondary" onClick={()=>navigate(view,"")}>Clear filter<X size={14}/></button></div>}<div className="table-head">{inventorySortFields.filter(({field})=>field!=="facility"||scope==="all").map(({field,label})=>{const direction=inventorySortDirection(listingSort,field);return <button type="button" key={field} className="inventory-sort-header" aria-label={label+(direction?", sorted "+direction:"")} onClick={()=>setSort(toggleInventorySort(listingSort,field))}>{label}{direction==="ascending"?<ArrowUp size={13} aria-hidden="true"/>:direction==="descending"?<ArrowDown size={13} aria-hidden="true"/>:null}</button>})}<span/></div><div className={"lock-list "+(scope==="all"?"all-facilities":"")}>{locks.map(l=><button className="lock-row" key={l.id} onClick={()=>openLock(l)}><span className="serial"><span className="lock-glyph"><LockKeyhole size={17}/></span><strong>{l.serial}</strong></span><span className="inventory-row-meta"><PhysicalColor value={l.color}/><Badge status={l.status} compact/><span className="unit">{l.unit?"Unit "+l.unit:"—"}</span></span>{scope==="all"&&<span className="facility-cell">{facilityName(l.facility_id)}</span>}<ChevronRight size={16} className="row-arrow"/></button>)}</div>{!locks.length&&!loading&&<div className="empty"><PackageOpen size={36}/><h3>{query?"No matching locks":facilities.length?"No locks here yet":"Add your first facility"}</h3><p>{query?"Try a different part of the serial number.":facilities.length?"Add a lock or import your existing inventory.":admin?"Create a facility in Administration to begin.":"Ask your administrator to assign you to a facility."}</p>{view==="inventory"&&!query&&facilities.length>0&&<button className="secondary" onClick={addLock}><Plus size={17}/>Add your first lock</button>}{!facilities.length&&admin&&<button className="secondary" onClick={openAdmin}>Open Administration</button>}</div>}<div className="table-footer"><span>{locks.length} of {total} locks{query?" matching “"+query+"”":""}</span>{total>locks.length&&<button className="secondary" disabled={loading} onClick={loadMore}>Load more</button>}<span><span className="live-dot"/>Facility access protected</span></div></section>}
{view==="admin"&&admin&&<><InventoryReconciliation revision={revision} read={readReconciliation}/><CubbyComboExport facilities={facilities} onImport={async payload=>{const result=await rpc("import_cubby_combo_export",payload);if(!result.error)setRevision(v=>v+1);return result}}/><section className="surface"><div className="section-heading"><div><h2>Facilities</h2><p>Independent inventory. One shared workspace.</p></div><button className="primary" onClick={()=>{setFacility({id:"",name:"",identifier:"",address:"",active:true});setPanel("facility")}}><Plus size={17}/>Add facility</button></div>{facilities.map(f=><button className="admin-row" key={f.id} onClick={()=>{setFacility({...f,address:f.address||""});setPanel("facility")}}><Building2 size={20}/><div><strong>{f.name}</strong>{f.address&&<small>{f.address}</small>}</div><span className={"badge "+(f.active?"available":"retired")}>{f.active?"Active":"Inactive"}</span><ChevronRight size={17}/></button>)}{!facilities.length&&<div className="empty"><Building2 size={30}/><h3>Start with your first facility</h3><p>Add its name and identifier. Inventory comes next.</p></div>}</section><section className="surface"><div className="section-heading"><div><h2>Team access</h2><p>Invite employees to set up their password and manage facility access.</p></div><button className="secondary" onClick={()=>{setAccount({email:"",name:"",role:"employee",active:true,facility_ids:[],registered:false});setPanel("account")}}><Plus size={17}/>Add employee</button></div>{accounts.map(a=><button className="admin-row" key={a.email} onClick={()=>{setAccount(a);setPanel("account")}}><div className="avatar small">{a.name[0]}</div><div><strong>{a.name}</strong><small>{a.email} · {a.role==="admin"?"All facilities":a.facility_ids.length+" facilities"}</small></div><span className={"badge "+(!a.active?"retired":a.setup_complete?"available":"vacant")}>{!a.active?"Inactive":a.setup_complete?"Active":"Setup pending"}</span><ChevronRight size={17}/></button>)}</section></>}
<footer className="main-footer"><img src="/brand/padlock.svg" alt="" width="17" height="19"/> Lock Manager </footer></main></div><nav className="mobile-nav">{nav.map(n=><button key={n.id} className={view===n.id?"active":""} aria-current={view===n.id?"page":undefined} onClick={()=>n.id==="admin"?openAdmin():navigate(n.id)}><n.icon size={20}/><span>{n.id==="inventory"?"Inventory":n.id==="admin"?"Admin":n.id==="walkthrough"?"Walk-Through":"Dashboard"}</span></button>)}<button aria-label="Sign out" onClick={signOut}><LogOut size={20}/><span>Sign out</span></button></nav>
{(selected||panel)&&<div className="overlay" onMouseDown={e=>{if(e.target===e.currentTarget)closePanel()}}><div className="detail-panel" role="dialog" aria-modal="true" aria-label={panel||"Lock details"} tabIndex={-1} ref={panelRef}><div className="panel-top"><button className="back" disabled={busy} onClick={closePanel}><ArrowLeft size={18}/>Back</button><button aria-label="Close panel" disabled={busy} onClick={closePanel}><X size={20}/></button></div>{error&&<div className="notice error" role="alert">{error}</div>}
{selected&&!panel&&<><span className="eyebrow">LOCK DETAILS</span><h2 className="lock-title">{selected.serial}</h2><div className="detail-sub"><Badge status={selected.status}/><PhysicalColor value={selected.color}/></div><p className="muted">{facilityName(selected.facility_id)}</p><LockCombination key={selected.id} lock={selected} busy={busy} read={readCombination} onCopied={()=>success("Combination copied")}/>
{hasAssignment===true?<section className="assignment-box"><span className="eyebrow">CURRENT ASSIGNMENT</span><h3>Unit {selected.unit}</h3><p>{statusNames[selected.status]}</p><button className="primary wide" disabled={busy} onClick={()=>mutate({action:"release",id:selected.id,version:selected.version},"Lock returned to inventory")}><PackageOpen size={18}/>Return to Inventory</button><small>Confirm physical lock recovery before returning it to inventory.</small>{selected.status==="unclassified"&&<div><Field label="Verified assignment purpose"><select value={assignmentType} onChange={e=>setAssignmentType(e.target.value)}>{["overlock","vacant","auction"].map(s=><option key={s} value={s}>{statusNames[s]}</option>)}</select></Field><button className="secondary wide" disabled={busy} onClick={()=>mutate({action:"classify",id:selected.id,version:selected.version,status:assignmentType},"Assignment purpose confirmed")}>Confirm assignment purpose</button></div>}</section>:hasAssignment===null?<p className="muted" role="status">Checking current assignment…</p>:selected.status==="available"?<form className="assignment-box" onSubmit={e=>{e.preventDefault();mutate({action:"assign",id:selected.id,version:selected.version,status:assignmentType,unit},"Lock assigned to Unit "+unit)}}><h3>Assign this lock</h3><div className="segmented">{["overlock","vacant","auction"].map(s=><button type="button" aria-pressed={assignmentType===s} key={s} className={assignmentType===s?"active":""} onClick={()=>setAssignmentType(s)}>{s[0].toUpperCase()+s.slice(1)}</button>)}</div><Field label="Unit number"><input value={unit} maxLength={60} autoComplete="off" required placeholder="e.g. 204" onChange={e=>setUnit(e.target.value)}/></Field><button className="primary wide" disabled={busy||!unit.trim()}>{busy?"Saving…":"Save assignment"}<Check size={18}/></button></form>:<div className="assignment-box"><p>This lock is {statusNames[selected.status].toLowerCase()}.</p><button className="primary wide" disabled={busy} onClick={()=>mutate({action:"status",id:selected.id,version:selected.version,status:"available"},"Lock returned to Available")}>Mark available</button></div>}
{selected.notes&&<section className="notes"><h3>Notes</h3><p>{selected.notes}</p></section>}<button className="secondary wide" onClick={editLock}>Edit lock details</button>{hasAssignment===false&&<div className="status-actions">{["missing","damaged","maintenance"].filter(s=>s!==selected.status).map(s=><button key={s} disabled={busy} onClick={()=>mutate({action:"status",id:selected.id,version:selected.version,status:s},"Status updated")}>Mark {statusNames[s]}</button>)}</div>}</>}
{(panel==="add"||panel==="edit")&&<><span className="eyebrow">LOCK INVENTORY</span><h2>{panel==="edit"?"Edit lock":"Add a lock"}</h2>{panel==="add"&&<p className="muted">New locks start as Available.</p>}<form onSubmit={saveLock}>{panel==="edit"?<div className="readonly-serial"><span>Serial number</span><strong>{selected?.serial}</strong></div>:<><Field label="Serial number"><input required pattern="[A-Za-z0-9]+" maxLength={100} autoComplete="off" value={form.serial} onChange={e=>setForm({...form,serial:e.target.value})}/></Field><Field label="Combination"><input required maxLength={200} type="text" autoComplete="off" spellCheck={false} value={form.combination} onChange={e=>setForm({...form,combination:e.target.value})}/></Field></>}<Field label="Physical color"><select value={form.color} onChange={e=>setForm({...form,color:e.target.value})}>{!form.color&&<option value="" disabled>{panel==="add"?"Choose a color (optional)":"Color not recorded"}</option>}{physicalColors.map(c=><option key={c}>{c}</option>)}</select></Field>{panel==="add"&&<Field label="Facility"><select required value={form.facility_id} onChange={e=>setForm({...form,facility_id:e.target.value})}>{facilities.filter(f=>f.active).map(f=><option value={f.id} key={f.id}>{f.name}</option>)}</select></Field>}<Field label="Notes (optional)"><textarea value={form.notes} maxLength={4000} onChange={e=>setForm({...form,notes:e.target.value})}/></Field><button className="primary wide" disabled={busy}>{busy?"Saving…":panel==="edit"?"Save Changes":"Save lock"}<Check size={18}/></button></form>{panel==="edit"&&selected&&<><LockCombination key={selected.id} lock={selected} busy={busy} read={readCombination} onCopied={()=>success("Combination copied")}/><section className="combination-change-section"><h3>Combination</h3><p>Only change this after checking the physical lock.</p><button className="secondary wide" disabled={busy} onClick={()=>{setPanel("combination")}}><KeyRound size={17}/>Change Combination</button></section></>}</>}
{panel==="combination"&&selected&&<CombinationChange serial={selected.serial} masked={selected.status==="overlock"||selected.status==="auction"} busy={busy} onCancel={()=>{setError("");setPanel("edit")}} onSave={(value,confirm)=>mutate({action:"change_combination",id:selected.id,version:selected.version,combination:value,confirm_combination:confirm,physical_verified:true},"Combination updated successfully.")}/>}

{panel==="facility"&&<><h2>{facility.id?"Edit facility":"Add facility"}</h2><form onSubmit={saveFacility}><Field label="Facility name"><input required maxLength={150} value={facility.name} onChange={e=>setFacility({...facility,name:e.target.value})}/></Field>{!facility.id&&<Field label="Facility identifier"><input required maxLength={60} value={facility.identifier} onChange={e=>setFacility({...facility,identifier:e.target.value})}/></Field>}<Field label="Address (optional)"><input value={facility.address} onChange={e=>setFacility({...facility,address:e.target.value})}/></Field>{facility.id&&<label className="checkbox"><input type="checkbox" checked={facility.active} onChange={e=>setFacility({...facility,active:e.target.checked})}/>Active facility</label>}<button disabled={busy} className="primary wide">Save facility</button></form></>}
{panel==="account"&&<><h2>{existingAccount?"Edit team access":"Authorize employee"}</h2><form onSubmit={saveAccount}><Field label="Full name"><input required value={account.name} onChange={e=>setAccount({...account,name:e.target.value})}/></Field><Field label="Work email"><input required type="email" disabled={!!existingAccount?.account_id} value={account.email} onChange={e=>setAccount({...account,email:e.target.value})}/></Field><Field label="Role"><select value={account.role} onChange={e=>setAccount({...account,role:e.target.value})}><option value="employee">Facility employee</option><option value="admin">Administrator</option></select></Field>{account.role==="employee"&&<fieldset><legend>Authorized facilities</legend>{facilities.map(f=><label className="checkbox" key={f.id}><input type="checkbox" checked={account.facility_ids.includes(f.id)} onChange={e=>setAccount({...account,facility_ids:e.target.checked?[...account.facility_ids,f.id]:account.facility_ids.filter(id=>id!==f.id)})}/>{f.name}</label>)}</fieldset>}<label className="checkbox"><input type="checkbox" checked={account.active} onChange={e=>setAccount({...account,active:e.target.checked})}/>Account active</label><button disabled={busy} className="primary wide">{sendOnSave?"Save & send invitation":"Save access"}</button></form>{!accountEmailAvailable&&<p className="muted account-email-note">Setup emails are unavailable until email delivery is configured. You can still save access.</p>}{existingAccount&&<div className="account-email-actions"><button type="button" className="secondary wide" disabled={busy||!existingAccount.active||!accountEmailAvailable} onClick={resendAccountEmail}>{busy?"Please wait…":"Resend setup email"}</button>{existingAccount.invitation_sent_at&&<p>Last setup email sent {new Date(existingAccount.invitation_sent_at).toLocaleString()}</p>}{!existingAccount.active&&<p>Save the account as active before sending a setup email.</p>}{canDeleteAccount&&<button type="button" className="secondary wide account-delete-button" disabled={busy} onClick={()=>{setPanel("account-delete");setError("");setMessage("")}}>Delete account…</button>}</div>}</>}
{panel==="account-delete"&&canDeleteAccount&&<>
 <h2>Delete account?</h2>
 <p className="account-delete-description">Permanently remove sign-in and facility access for <strong>{existingAccount.email}</strong>. Any inspection and audit history will remain.</p>
 <div className="account-email-actions">
  <button type="button" className="primary wide account-delete-confirm" disabled={busy} onClick={deleteAccount}>{busy?"Deleting…":"Permanently delete account"}</button>
  <button type="button" className="secondary wide" disabled={busy} onClick={()=>{setPanel("account");setError("")}}>Cancel</button>
 </div>
</>}
{panel==="import"&&<><h2>Import locks</h2><p className="muted">Add up to 1,000 locks per CSV. Existing records are never overwritten.</p><button className="secondary" onClick={()=>download("lock-import-template.csv","serial,combination,color,facility,status,unit,notes\n") }><Download size={16}/>Download CSV template</button><p className="import-help">Use your facility identifier in the facility column. Keep serial and combination columns formatted as text to preserve leading zeros.</p><input ref={fileInput} type="file" accept=".csv,text/csv" aria-label="Choose inventory CSV" disabled={busy} onChange={e=>e.target.files?.[0]&&readCsv(e.target.files[0])}/>{busy&&<p>Checking inventory…</p>}{importData&&<div className="import-summary"><h3>{importData.valid.length} records ready</h3>{importData.errors.length?<><p>Fix these issues, then choose the corrected file.</p><ul>{importData.errors.slice(0,50).map((s:string,i:number)=><li key={i}>{s}</li>)}</ul></>:<><p>Facility references, serials, combinations, and statuses passed validation.</p><button className="primary wide" disabled={busy} onClick={commitImport}>Import {importData.valid.length} locks</button></>}</div>}</>}
{panel==="export"&&<><h2>Export inventory</h2><p className="muted">Download {total} locks matching your current facility, search, and status filters.</p><label className="checkbox"><input type="checkbox" checked={includeCombos} onChange={e=>setIncludeCombos(e.target.checked)}/>Include combinations</label>{includeCombos&&<p className="import-help">This file will contain usable lock combinations. Keep it private.</p>}<button className="primary wide" disabled={busy} onClick={exportCsv}><Download size={17}/>{busy?"Preparing…":"Download CSV"}</button></>}
</div></div>}</div>
}
