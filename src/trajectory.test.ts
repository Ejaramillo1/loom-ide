import {describe,it,expect} from 'vitest';
import {mergeEvents,eventLabel,validTraceId,inspectRecord,type TraceEvent} from './trajectory';
const ev=(s:string):TraceEvent=>({eventId:'id:'+s,sourceSeq:s,eventType:'tool/call',occurredAtMs:'1',eventJson:'{"data":{"name":"<script>"}}',contentHash:s});
describe('trajectory projection',()=>{
 it('orders decimal strings beyond Number limits and deduplicates',()=>expect(mergeEvents([ev('9007199254740993')],[ev('9007199254740992'),ev('9007199254740993')]).map(e=>e.sourceSeq)).toEqual(['9007199254740992','9007199254740993']));
 it('rejects gaps and conflicting records',()=>{expect(()=>mergeEvents([ev('0')],[ev('2')])).toThrow();expect(()=>mergeEvents([ev('0')],[{...ev('0'),contentHash:'different'}])).toThrow();});
 it('preserves untrusted text for textContent rendering',()=>{expect(eventLabel(ev('0'))).toContain('<script>');expect(validTraceId('../x')).toBe(false);});
});
it("matches tools only by scoped call ID and shows actual interval",()=>{
  const call:TraceEvent={...ev("1"),eventType:"tool/call",eventJson:JSON.stringify({data:{turn:1,step:1,callId:"a",arguments:"bad json"}}),occurredAtMs:"10"};
  const result:TraceEvent={...ev("2"),eventType:"tool/result",eventJson:JSON.stringify({data:{turn:1,step:1,message:{toolCallId:"a",content:"done"}}}),occurredAtMs:"30"};
  expect(inspectRecord(call,[call,result],"Input")).toBe("bad json");
  expect(inspectRecord(call,[call,result],"Timing")).toContain("20 ms");
});
it("pairs native model attempts, not other retry attempts, and shows normalized messages",()=>{
 const request:TraceEvent={...ev("0"),eventType:"model/request",eventJson:JSON.stringify({data:{attemptId:"attempt1",turnId:"turn1",messages:[{Role:"user",Content:"hello"}]}})};
 const response:TraceEvent={...ev("1"),eventType:"model/response",eventJson:JSON.stringify({data:{attemptId:"attempt1",turnId:"turn1",content:"answer",durationMs:19}})};
 const retry:TraceEvent={...ev("2"),eventType:"model/response",eventJson:JSON.stringify({data:{attemptId:"attempt2",turnId:"turn1",content:"other"}})};
 expect(inspectRecord(response,[request,response,retry],"Input")).toContain("hello");
 expect(inspectRecord(request,[request,response,retry],"Output")).toContain("answer");
 expect(inspectRecord(request,[request,response,retry],"Timing")).toContain("19 ms");
});

import {list,meta,page} from './trajectory';
const ID="trj_"+"a".repeat(64),ROOT="trj_"+"b".repeat(64);
const goodMeta=(o:Record<string,unknown>={})=>({project:"demo",traceId:ID,rootTraceId:ROOT,sourceSessionId:"sess-1",nextSeq:"0",headerJson:"{}",inheritedEventCount:"0",...o});
const goodEvent=(seq="0",o:Record<string,unknown>={})=>({eventId:ID+":"+seq,sourceSeq:seq,eventType:"tool/call",occurredAtMs:"1",eventJson:JSON.stringify({type:"tool/call",seq:Number(seq),data:{}}),contentHash:"h"+seq,...o});
const goodPage=(o:Record<string,unknown>={})=>({metadata:goodMeta(),events:[goodEvent("0")],nextCursor:"c1",hasMore:false,snapshotHighWatermark:"1",coverage:"contiguous",...o});
describe('trajectory wire validators',()=>{
 it('meta rejects a wrong project, a bad trj_ id, and a bad sequence',()=>{
  expect(()=>meta(goodMeta({project:"other"}),"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta(goodMeta({traceId:"trj_xyz"}),"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta(goodMeta({traceId:"trj_"+"A".repeat(64)}),"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta(goodMeta({rootTraceId:"not-an-id"}),"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta(goodMeta({nextSeq:"01"}),"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta(goodMeta({nextSeq:"-1"}),"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta(goodMeta({inheritedEventCount:"1.5"}),"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta(goodMeta({headerJson:42}),"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta(goodMeta({sourceSessionId:0}),"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta(goodMeta({loomSessionId:7}),"demo")).toThrow("Invalid Loom session");
  expect(()=>meta(goodMeta({parentSourceSessionId:{}}),"demo")).toThrow("Invalid parent session");
  expect(()=>meta(null,"demo")).toThrow("Invalid trajectory metadata");
  expect(()=>meta([goodMeta()],"demo")).toThrow("Invalid trajectory metadata");
  expect(meta(goodMeta(),"demo").traceId).toBe(ID);
  expect(meta(goodMeta({loomSessionId:"loom-1",parentSourceSessionId:"sess-0"}),"demo").loomSessionId).toBe("loom-1");
 });
 it('list rejects a non-array, a bad cursor, a non-boolean hasMore, and a bad member',()=>{
  expect(()=>list({trajectories:{},nextCursor:"",hasMore:false},"demo")).toThrow("Invalid trajectory list");
  expect(()=>list({trajectories:[],nextCursor:7,hasMore:false},"demo")).toThrow("Invalid trajectory list");
  expect(()=>list({trajectories:[],nextCursor:"",hasMore:"no"},"demo")).toThrow("Invalid trajectory list");
  expect(()=>list({trajectories:[goodMeta({project:"other"})],nextCursor:"",hasMore:false},"demo")).toThrow("Invalid trajectory metadata");
  expect(list({trajectories:[goodMeta()],nextCursor:"",hasMore:false},"demo").trajectories).toHaveLength(1);
 });
 it('page rejects non-contiguous coverage and a bad watermark',()=>{
  expect(()=>page(goodPage({coverage:"partial"}),"demo",ID)).toThrow("Invalid trajectory page");
  expect(()=>page(goodPage({coverage:undefined}),"demo",ID)).toThrow("Invalid trajectory page");
  expect(()=>page(goodPage({snapshotHighWatermark:"x"}),"demo",ID)).toThrow("Invalid trajectory page");
  expect(()=>page(goodPage({snapshotHighWatermark:""}),"demo",ID)).toThrow("Invalid trajectory page");
  expect(()=>page(goodPage({events:{}}),"demo",ID)).toThrow("Invalid trajectory page");
  expect(()=>page(goodPage({nextCursor:null}),"demo",ID)).toThrow("Invalid trajectory page");
  expect(page(goodPage({snapshotHighWatermark:"-1"}),"demo",ID).snapshotHighWatermark).toBe("-1");
 });
 it('page rejects metadata for a different stream',()=>{
  expect(()=>page(goodPage(),"demo",ROOT)).toThrow("Wrong trajectory stream");
  expect(()=>page(goodPage({metadata:goodMeta({traceId:ROOT})}),"demo",ID)).toThrow("Wrong trajectory stream");
 });
 it('page rejects event id, type, and sequence mismatches',()=>{
  expect(()=>page(goodPage({events:[goodEvent("0",{eventId:ID+":1"})]}),"demo",ID)).toThrow("Invalid trajectory event");
  expect(()=>page(goodPage({events:[goodEvent("0",{eventId:ROOT+":0"})]}),"demo",ID)).toThrow("Invalid trajectory event");
  expect(()=>page(goodPage({events:[goodEvent("0",{sourceSeq:"01"})]}),"demo",ID)).toThrow("Invalid trajectory event");
  expect(()=>page(goodPage({events:[goodEvent("0",{eventJson:JSON.stringify({type:"tool/result",seq:0,data:{}})})]}),"demo",ID)).toThrow("Invalid logical event");
  expect(()=>page(goodPage({events:[goodEvent("0",{eventJson:JSON.stringify({type:"tool/call",seq:5,data:{}})})]}),"demo",ID)).toThrow("Invalid logical event");
  expect(()=>page(goodPage({events:[goodEvent("0",{eventJson:JSON.stringify({type:"tool/call",seq:"0",data:{}})})]}),"demo",ID)).toThrow("Invalid logical event");
  expect(()=>page(goodPage({events:[goodEvent("0",{eventJson:JSON.stringify({type:"tool/call",seq:0.5,data:{}})})]}),"demo",ID)).toThrow("Invalid logical event");
  expect(()=>page(goodPage({events:[goodEvent("0",{eventJson:"not json"})]}),"demo",ID)).toThrow();
  expect(()=>page(goodPage({events:[goodEvent("0",{contentHash:9})]}),"demo",ID)).toThrow("Invalid trajectory event");
  expect(page(goodPage(),"demo",ID).events).toHaveLength(1);
 });
});
