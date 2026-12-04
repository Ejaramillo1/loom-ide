// The wire format uses decimal strings; never coerce sequences to Number.
export interface TraceMeta { project:string; traceId:string; rootTraceId:string; sourceSessionId:string; nextSeq:string; headerJson:string; inheritedEventCount:string; parentSourceSessionId?:string; loomSessionId?:string }
export interface TraceEvent { eventId:string; sourceSeq:string; eventType:string; occurredAtMs:string; eventJson:string; contentHash:string }
export interface TracePage {metadata:TraceMeta;events:TraceEvent[];nextCursor:string;hasMore:boolean;snapshotHighWatermark:string;coverage:string}
export interface TraceList {trajectories:TraceMeta[];nextCursor:string;hasMore:boolean}
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const text=(v:unknown):v is string=>typeof v==="string";
const seq=(v:unknown):v is string=>text(v)&&/^(0|[1-9]\d*)$/.test(v);
export const validTraceId=(v:unknown):v is string=>text(v)&&/^trj_[a-f0-9]{64}$/.test(v);
export function meta(v:unknown,project:string):TraceMeta{
 if(!record(v)||v.project!==project||!validTraceId(v.traceId)||!validTraceId(v.rootTraceId)||!text(v.sourceSessionId)||!seq(v.nextSeq)||!text(v.headerJson)||!seq(v.inheritedEventCount))throw Error("Invalid trajectory metadata");
 if(v.loomSessionId!==undefined&&!text(v.loomSessionId))throw Error("Invalid Loom session");
 if(v.parentSourceSessionId!==undefined&&!text(v.parentSourceSessionId))throw Error("Invalid parent session");
 return v as unknown as TraceMeta;
}
export function list(v:unknown,project:string):TraceList{
 if(!record(v)||!Array.isArray(v.trajectories)||!text(v.nextCursor)||typeof v.hasMore!=="boolean")throw Error("Invalid trajectory list");
 return {trajectories:v.trajectories.map(x=>meta(x,project)),nextCursor:v.nextCursor,hasMore:v.hasMore};
}
export function page(v:unknown,project:string,id:string):TracePage{
 if(!record(v)||!Array.isArray(v.events)||!text(v.nextCursor)||typeof v.hasMore!=="boolean"||!(seq(v.snapshotHighWatermark)||v.snapshotHighWatermark==="-1")||v.coverage!=="contiguous")throw Error("Invalid trajectory page");
 const m=meta(v.metadata,project);if(m.traceId!==id)throw Error("Wrong trajectory stream");
 const events=v.events.map(e=>{
  if(!record(e)||!seq(e.sourceSeq)||e.eventId!==id+":"+e.sourceSeq||!text(e.eventType)||!seq(e.occurredAtMs)||!text(e.eventJson)||!text(e.contentHash))throw Error("Invalid trajectory event");
  const raw:unknown=JSON.parse(e.eventJson);
  if(!record(raw)||raw.type!==e.eventType||typeof raw.seq!=="number"||!Number.isSafeInteger(raw.seq)||BigInt(raw.seq)!==BigInt(e.sourceSeq))throw Error("Invalid logical event");
  return e as unknown as TraceEvent;
 });
 return {metadata:m,events,nextCursor:v.nextCursor,hasMore:v.hasMore,snapshotHighWatermark:v.snapshotHighWatermark,coverage:v.coverage};
}
export function mergeEvents(existing:TraceEvent[],incoming:TraceEvent[]):TraceEvent[]{
 const byId=new Map(existing.map(e=>[e.eventId,e]));
 for(const e of incoming){const old=byId.get(e.eventId);if(old&&(old.contentHash!==e.contentHash||old.eventJson!==e.eventJson))throw Error("Conflicting event");byId.set(e.eventId,e);}
 const all=[...byId.values()].sort((a,b)=>BigInt(a.sourceSeq)<BigInt(b.sourceSeq)?-1:BigInt(a.sourceSeq)>BigInt(b.sourceSeq)?1:0);
 for(let i=1;i<all.length;i++)if(BigInt(all[i].sourceSeq)!==BigInt(all[i-1].sourceSeq)+1n)throw Error("Missing history");
 return all;
}
export function eventLabel(e:TraceEvent):string{
 const v:unknown=JSON.parse(e.eventJson);const d=record(v)&&record(v.data)?v.data:{};
 return [e.eventType,typeof d.turn==="number"?"turn "+d.turn:"",typeof d.step==="number"?"step "+d.step:"",typeof d.name==="string"?d.name:""].filter(Boolean).join(" · ");
}

export type InspectorTab="Summary"|"Input"|"Output"|"Timing"|"Raw";
const rawEvent=(e:TraceEvent)=>JSON.parse(e.eventJson) as Record<string,unknown>;
const dataOf=(e:TraceEvent)=>{const r=rawEvent(e);return record(r.data)?r.data:{};};
// Scope pairing to a single stream, using explicit source seq references first.
export function pairedRecords(selected:TraceEvent,events:TraceEvent[]):TraceEvent[]{
 const d=dataOf(selected),raw=rawEvent(selected);
 const tool=selected.eventType==="tool/call"||selected.eventType==="tool/result";
 const model=selected.eventType==="model/request"||selected.eventType==="model/response";
 if(!tool&&!model)return [selected];
 const opposite=selected.eventType==="tool/call"?"tool/result":selected.eventType==="tool/result"?"tool/call":selected.eventType==="model/request"?"model/response":"model/request";
 const callId=(x:Record<string,unknown>)=>x.callId??(record(x.message)?x.message.toolCallId:undefined);
 const refs=(x:Record<string,unknown>)=>Array.isArray(x.sourceEventSeqs)?x.sourceEventSeqs:[];
 const candidates=events.filter(e=>{
  if(e.eventType!==opposite)return false;
  const other=dataOf(e),r=rawEvent(e);
  if(refs(raw).some(n=>String(n)===e.sourceSeq)||refs(r).some(n=>String(n)===selected.sourceSeq))return true;
  if(model)return text(d.attemptId)&&d.attemptId===other.attemptId&&d.turnId===other.turnId;
  return text(callId(d))&&callId(d)===callId(other)&&d.turnId===other.turnId&&d.turn===other.turn&&d.step===other.step;
 });
 return candidates.length===1?[selected,candidates[0]].sort((a,b)=>BigInt(a.sourceSeq)<BigInt(b.sourceSeq)?-1:1):[selected];
}
export function inspectRecord(selected:TraceEvent,events:TraceEvent[],tab:InspectorTab):string{
 const records=pairedRecords(selected,events);
 const raw=records.map(rawEvent);
 if(tab==="Raw")return JSON.stringify(raw.length===1?raw[0]:raw,null,2);
 const d=dataOf(selected);
 if(tab==="Summary")return eventLabel(selected)+"\nSource sequence "+selected.sourceSeq+"\n"+(records.length===2?"Matched records: "+records.map(e=>e.sourceSeq).join(", "):"No unambiguous paired record loaded. Context reconstruction unavailable.");
 if(tab==="Timing"){
  const completed=records.find(e=>typeof dataOf(e).durationMs==="number");
  if(completed)return "Recorded operation duration: "+dataOf(completed).durationMs+" ms.";
  if(records.length!==2)return "Recorded time: "+selected.occurredAtMs+" ms since Unix epoch. Duration unknown.";
  const delta=BigInt(records[1].occurredAtMs)-BigInt(records[0].occurredAtMs);
  return delta<0n?"Clock anomaly; duration unknown.":"Recorded interval: "+delta+" ms (not exclusive execution time).";
 }
 const input=records.find(e=>e.eventType==="tool/call"||e.eventType==="model/request");
 const output=records.find(e=>e.eventType==="tool/result"||e.eventType==="model/response");
 const value=tab==="Input"?(input?(input.eventType==="model/request"?dataOf(input):dataOf(input).arguments):d.userMessage??d.message??d.header??d):output?dataOf(output):d.stream??d.message??d;
 return typeof value==="string"?value:JSON.stringify(value,null,2);
}
