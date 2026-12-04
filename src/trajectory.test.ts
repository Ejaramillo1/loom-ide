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
