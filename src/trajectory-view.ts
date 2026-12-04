import {trajectoryRead} from "./api";
import {list,page,mergeEvents,eventLabel,validTraceId,inspectRecord,type InspectorTab,type TraceMeta,type TraceEvent} from "./trajectory";

export function installTrajectoryView() {
 const el=(id:string)=>document.getElementById("trajectory-"+id)!;
 const projectInput=el("project") as HTMLInputElement;
 let generation=0, project="", active=false, busy=false, revoked=false;
 let roots:TraceMeta[]=[], sessions:TraceMeta[]=[], events:TraceEvent[]=[];
 let root="", selected="", rootCursor="", sessionCursor="", eventCursor="";
 let currentMeta:TraceMeta|undefined;
 let inspected:TraceEvent|undefined,tab:InspectorTab="Summary",offline=false;
 let rootsMore=false,sessionsMore=false,eventsMore=false;
 const status=(s:string)=>{el("status").textContent=s;};
 const clear=()=>{roots=[];sessions=[];events=[];root="";selected="";rootCursor="";sessionCursor="";eventCursor="";currentMeta=undefined;rootsMore=sessionsMore=eventsMore=false;inspected=undefined;el("inspector").textContent="";render();};
 const button=(label:string,selected:boolean,fn:()=>void)=>{const b=document.createElement("button");b.type="button";b.className="btn ghost";b.textContent=label;b.setAttribute("aria-pressed",String(selected));b.addEventListener("click",fn);return b;};
 function renderInspector(){
  const tabs:InspectorTab[]=["Summary","Input","Output","Timing","Raw"];
  el("tabs").replaceChildren(...tabs.map(t=>button(t,tab===t,()=>{tab=t;renderInspector();})));
  el("inspector").textContent=inspected?inspectRecord(inspected,events,tab):"Select a recorded event.";
 }
 function render(){
  el("runs").replaceChildren(...roots.map(m=>button(m.loomSessionId??m.sourceSessionId,m.traceId===root,()=>void selectRoot(m.traceId))));
  const parents=new Map(sessions.map(m=>[m.sourceSessionId,m.loomSessionId??m.sourceSessionId]));
  el("sessions").replaceChildren(...sessions.map(m=>button((m.parentSourceSessionId?"↳ "+(parents.get(m.parentSourceSessionId)??"parent not loaded")+" / ":"")+(m.loomSessionId??m.sourceSessionId),m.traceId===selected,()=>void selectStream(m.traceId))));
  el("events").replaceChildren(...events.map(e=>button("#"+e.sourceSeq+" "+(currentMeta&&BigInt(e.sourceSeq)<BigInt(currentMeta.inheritedEventCount)?"[inherited] ":"")+eventLabel(e),e.eventId===inspected?.eventId,()=>{inspected=e;tab="Summary";render();})));
  renderInspector();
  el("more-runs").hidden=!rootsMore;el("more-sessions").hidden=!sessionsMore;el("more-events").hidden=!eventsMore;
 }
 const mergeMeta=(old:TraceMeta[],next:TraceMeta[])=>[...new Map([...old,...next].map(m=>[m.traceId,m])).values()];
 async function request(fn:(g:number)=>Promise<void>){
  if(busy||!active||revoked)return;
  busy=true;const g=generation;
  try{await fn(g);if(g===generation)offline=false;}
  catch(e){if(g!==generation)return;const msg=String(e);if(/HTTP (401|403)/.test(msg)){revoked=true;clear();status("Access revoked — trajectory data cleared.");}else {offline=true;status("Trajectory unavailable: "+msg);}}
  finally{if(g===generation)busy=false;}
 }
 async function loadRoots(reset=false){
  await request(async(g)=>{
   const result=list(await trajectoryRead(project,null,null,reset?null:rootCursor||null),project);
   if(g!==generation)return;
   roots=mergeMeta(reset?[]:roots,result.trajectories);rootCursor=result.nextCursor;rootsMore=result.hasMore;render();
   status(roots.length?"Select a run to inspect its durable sessions.":"No retained trajectories for this project.");
  });
 }
 async function loadSessions(){
  await request(async g=>{
   const result=list(await trajectoryRead(project,null,root,sessionCursor||null),project);
   if(g!==generation)return;
   sessions=mergeMeta(sessions,result.trajectories);sessionCursor=result.nextCursor;sessionsMore=result.hasMore;render();
  });
 }
 async function selectRoot(id:string){
  generation++;busy=false;root=id;selected="";sessions=[];events=[];currentMeta=undefined;sessionCursor=eventCursor="";sessionsMore=eventsMore=false;inspected=undefined;el("inspector").textContent="";render();
  const g=generation;await loadSessions();if(g===generation&&!revoked)await selectStream(id);
 }
 async function loadEvents(){
  if(!selected)return;
  await request(async g=>{
   const p=page(await trajectoryRead(project,selected,null,eventCursor||null),project,selected);
   if(g!==generation)return;
   events=mergeEvents(events,p.events);currentMeta=p.metadata;eventCursor=p.nextCursor;eventsMore=p.hasMore;render();
   status(events.length+" loaded records · watermark "+p.snapshotHighWatermark+(p.hasMore?" · more history available":" · caught up to recorded boundary")+" · completion not inferred");
  });
 }
 async function selectStream(id:string){
  generation++;busy=false;selected=id;events=[];eventCursor="";eventsMore=false;currentMeta=undefined;inspected=undefined;el("inspector").textContent="";render();await loadEvents();
 }
 async function start(p:string,trace?:string){
  active=true;generation++;busy=false;revoked=false;offline=false;project=p;projectInput.value=p;clear();status("Loading retained trajectories…");
  const g=generation;await loadRoots(true);
  if(g!==generation||revoked||!trace||!validTraceId(trace))return;
  // Resolve the exact trace only via an authorized event-page read.
  await request(async gen=>{
   const first=page(await trajectoryRead(project,trace,null,null),project,trace);
   if(gen!==generation)return;
   root=first.metadata.rootTraceId;selected=trace;currentMeta=first.metadata;events=mergeEvents([],first.events);eventCursor=first.nextCursor;eventsMore=first.hasMore;render();
  });
  if(g===generation&&root)await loadSessions();
 }
 el("refresh").addEventListener("click",()=>{if(revoked||!selected)void start(projectInput.value.trim());else void loadEvents();});
 projectInput.addEventListener("change",()=>void start(projectInput.value.trim()));
 el("more-runs").addEventListener("click",()=>void loadRoots());
 el("more-sessions").addEventListener("click",()=>void loadSessions());
 el("more-events").addEventListener("click",()=>void loadEvents());
 window.setInterval(()=>{if(active&&!document.hidden&&!revoked&&!offline&&selected&&!eventsMore&&!busy)void loadEvents();},2000);
 return {start,stop(){active=false;generation++;busy=false;clear();},open(project:string,id:string){return start(project,id);}};
}
