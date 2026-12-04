import {describe,it,expect,vi} from "vitest";
import {runNativeTurn} from "./turn-orchestrator";
import {NativeToolRegistry} from "./tool-registry";
function setup(){
 const history:any[]=[];const store={read:vi.fn(async()=>history.slice()),append:vi.fn(async(_s,_w,m)=>{history.push(m)})};
 const tools=new NativeToolRegistry();tools.register({name:"calc",description:"calculator",parseInput:x=>x,authorize:()=>true,execute:async(_c,input)=>Number(input)+1});
 const model={generate:vi.fn()};const deps={store,tools,model,context:{userId:"u",workspaceId:"w"}};
 const request={sessionId:"s",workspaceId:"w",userId:"u",message:"hi",signal:new AbortController().signal};
 return {history,store,tools,model,deps,request};
}
describe("native turn orchestration",()=>{
 it("persists user and final assistant messages",async()=>{const x=setup();x.model.generate.mockResolvedValueOnce({content:"hello"});await expect(runNativeTurn(x.deps,x.request)).resolves.toBe("hello");expect(x.history.map(m=>m.role)).toEqual(["user","assistant"]);});
 it("uses the durable task ID as the user message ID for retry deduplication",async()=>{
  const x=setup();x.model.generate.mockResolvedValueOnce({content:"accepted"});
  await expect(runNativeTurn(x.deps,{...x.request,taskId:"8c6a4b2e-6d91-4d2b-94a1-4f5d9e2a1c33"})).resolves.toBe("accepted");
  expect(x.history[0].id).toBe("8c6a4b2e-6d91-4d2b-94a1-4f5d9e2a1c33");
 });
 it("dispatches tools and resumes model loop",async()=>{const x=setup();x.model.generate.mockResolvedValueOnce({toolCalls:[{id:"call1",name:"calc",input:1}]}).mockResolvedValueOnce({content:"done"});await expect(runNativeTurn(x.deps,x.request)).resolves.toBe("done");expect(x.history.map(m=>m.role)).toEqual(["user","assistant","tool","assistant"]);expect(x.history[2].content).toBe("2");});
 it("passes a stable task-scoped idempotency key to tool execution",async()=>{
  const x=setup();const invoke=vi.spyOn(x.tools,"invoke");
  x.model.generate.mockResolvedValueOnce({toolCalls:[{id:"provider-call-7",name:"calc",input:1}]}).mockResolvedValueOnce({content:"done"});
  await expect(runNativeTurn(x.deps,{...x.request,taskId:"task-123"})).resolves.toBe("done");
  expect(invoke).toHaveBeenCalledWith(expect.objectContaining({context:expect.objectContaining({idempotencyKey:"task-123:provider-call-7"})}));
 });
 it("writes tool failures as tool-result data and continues",async()=>{const x=setup();x.model.generate.mockResolvedValueOnce({toolCalls:[{id:"1",name:"missing",input:null}]}).mockResolvedValueOnce({content:"handled"});await expect(runNativeTurn(x.deps,x.request)).resolves.toBe("handled");expect(x.history[2].content).toContain("Unknown tool");});
 it("rejects duplicate tool-call IDs before invoking any tool",async()=>{
  const x=setup();const invoke=vi.spyOn(x.tools,"invoke");
  x.model.generate.mockResolvedValueOnce({toolCalls:[
   {id:"same",name:"calc",input:1},
   {id:"same",name:"calc",input:2}
  ]});
  await expect(runNativeTurn(x.deps,x.request)).rejects.toThrow("invalid, empty, or duplicate tool call");
  expect(invoke).not.toHaveBeenCalled();
  expect(x.history.some(m=>m.role==="tool")).toBe(false);
 });
 it("rejects malformed model tool-call payloads before dispatch",async()=>{
  const x=setup();const invoke=vi.spyOn(x.tools,"invoke");
  x.model.generate.mockResolvedValueOnce({toolCalls:[{id:" ",name:"calc",input:1}]});
  await expect(runNativeTurn(x.deps,x.request)).rejects.toThrow("invalid, empty, or duplicate tool call");
  expect(invoke).not.toHaveBeenCalled();
 });
 it("rejects invalid tool names and non-array tool-call lists",async()=>{
  const x=setup();
  x.model.generate.mockResolvedValueOnce({toolCalls:[{id:"valid",name:" bad name",input:1}]});
  await expect(runNativeTurn(x.deps,x.request)).rejects.toThrow("invalid, empty, or duplicate tool call");
  const y=setup();
  y.model.generate.mockResolvedValueOnce({toolCalls:"not-an-array"} as never);
  await expect(runNativeTurn(y.deps,y.request)).rejects.toThrow("invalid tool-call list");
 });
 it("blocks mismatched scope and empty message",async()=>{const x=setup();await expect(runNativeTurn(x.deps,{...x.request,userId:"other"})).rejects.toThrow("scope mismatch");await expect(runNativeTurn(x.deps,{...x.request,message:" "})).rejects.toThrow("required");});
 it("enforces tool round ceiling",async()=>{const x=setup();x.model.generate.mockResolvedValue({toolCalls:[{id:"x",name:"calc",input:1}]});await expect(runNativeTurn(x.deps,{...x.request,maxToolRounds:0})).rejects.toThrow("tool-round limit");});
 it("propagates cancellation before model generation",async()=>{const x=setup();const c=new AbortController();c.abort();await expect(runNativeTurn(x.deps,{...x.request,signal:c.signal})).rejects.toThrow();expect(x.model.generate).not.toHaveBeenCalled();});
});
