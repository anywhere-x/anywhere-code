import assert from "node:assert/strict";
import test from "node:test";
import { createDeviceHostSelection, type DeviceHostSelectionState } from "../src/services/deviceHostSelection";
import type { DeviceHostSelectionFrame } from "../../contracts/device-host-selection";
const input=(id="a",revision="1")=>({window_id:"window",selection_revision:revision,connection_id:id});
const tick=async()=>{await Promise.resolve();await Promise.resolve();};
test("committed selection opens proactively, stale A callbacks cannot revive it, and stop aborts current stream",async()=>{
 const calls:Array<{signal:AbortSignal;frame(value:DeviceHostSelectionFrame):void;resolve():void}>=[];const states:DeviceHostSelectionState[]=[];
 const selection=createDeviceHostSelection({open:(_input,signal,frame)=>new Promise<void>(resolve=>{calls.push({signal,frame,resolve});})},state=>states.push(state));
 selection.select(input());assert.equal(calls.length,1);assert.equal(states.at(-1)?.state,"connecting");
 calls[0].frame({state:"ready"});assert.equal(states.at(-1)?.state,"ready");
 selection.select(input("b","2"));assert.equal(calls[0].signal.aborted,true);assert.equal(calls.length,2);
 calls[0].frame({state:"ready"});calls[0].resolve();await tick();assert.equal(states.at(-1)?.state,"connecting");
 selection.stop();assert.equal(calls[1].signal.aborted,true);calls[1].frame({state:"ready"});calls[1].resolve();await tick();assert.equal(states.at(-1)?.state,"idle");
});
test("explicit retry keeps the same current selection but starts a new fenced attempt",async()=>{
 const calls:Array<{input:ReturnType<typeof input>;signal:AbortSignal;frame(value:DeviceHostSelectionFrame):void;resolve():void}>=[];const states:DeviceHostSelectionState[]=[];
 const selection=createDeviceHostSelection({open:(selected,signal,frame)=>new Promise<void>(resolve=>{calls.push({input:selected,signal,frame,resolve});})},state=>states.push(state));
 const selected=input();selection.select(selected);calls[0].frame({state:"error",code:"DEVICE_UNAVAILABLE",retryable:false});calls[0].resolve();await tick();
 assert.equal(selection.retry(input("b","2")),false);assert.equal(calls.length,1);
 assert.equal(selection.retry(selected),true);assert.equal(calls.length,2);assert.deepEqual(calls[1].input,selected);assert.equal(calls[0].signal.aborted,true);
 calls[0].frame({state:"ready"});assert.equal(states.at(-1)?.state,"connecting");calls[1].frame({state:"ready"});assert.equal(states.at(-1)?.state,"ready");
 assert.equal(selection.retry(selected),false);selection.stop();assert.equal(selection.retry(selected),false);calls[1].resolve();await tick();
});

test("a retryable producer error clears readiness and can recover on the same subscription", async () => {
 const states: DeviceHostSelectionState[] = [];
 let frame!: (value: DeviceHostSelectionFrame) => void;
 let end!: () => void;
 let signal!: AbortSignal;
 let calls = 0;
 const selection = createDeviceHostSelection({ open: (_input, active, receive) => new Promise<void>(resolve => { calls++; signal = active; frame = receive; end = resolve; }) }, state => states.push(state));
 const selected = input();
 selection.select(selected);
 frame({ state: "ready" });
 assert.deepEqual(selection.readySelection(selected), selected);
 frame({ state: "error", code: "DEVICE_UNAVAILABLE", retryable: true });
 assert.deepEqual(states.at(-1), { state: "error", code: "DEVICE_UNAVAILABLE" });
 assert.equal(selection.readySelection(selected), null);
 assert.equal(signal.aborted, false);
 frame({ state: "connecting" });
 frame({ state: "ready" });
 assert.deepEqual(selection.readySelection(selected), selected);
 assert.equal(calls, 1);
 selection.stop(); end(); await tick();
});

test("a recovered stream starts a fresh bounded retry budget at the next loss", async t => {
 t.mock.timers.enable({ apis: ["setTimeout"] });
 const streams: { frame(value: DeviceHostSelectionFrame): void; end(): void }[] = [];
 const states: DeviceHostSelectionState[] = [];
 const selection = createDeviceHostSelection({ open: (_input, _signal, frame) => new Promise<void>(end => streams.push({ frame, end })) }, state => states.push(state));
 try {
  selection.select(input());
  for (const delay of [500, 1000, 2000]) {
   streams.at(-1)!.end();
   await tick();
   t.mock.timers.tick(delay);
  }
  assert.equal(streams.length, 4);
  streams.at(-1)!.frame({ state: "ready" });
  streams.at(-1)!.end();
  await tick();
  assert.equal(states.at(-1)?.state, "connecting");
  t.mock.timers.tick(500);
  assert.equal(streams.length, 5);
 } finally {
  selection.stop();
 }
});

test("only the current selection retries at most three times and authorization errors never retry",async()=>{
 const originalSet=globalThis.setTimeout,originalClear=globalThis.clearTimeout;
 const timers=new Map<number,()=>void>();let seq=0,calls=0;const states:DeviceHostSelectionState[]=[];
 globalThis.setTimeout=((callback:()=>void)=>{const id=++seq;timers.set(id,callback);return id;}) as unknown as typeof setTimeout;
 globalThis.clearTimeout=((id:number)=>{timers.delete(id);}) as unknown as typeof clearTimeout;
 try{
  const selection=createDeviceHostSelection({open:async()=>{calls++;throw new Error("network");}},state=>states.push(state));
  selection.select(input());await tick();
  for(let index=0;index<3;index++){const [id,run]=timers.entries().next().value!;timers.delete(id);run();await tick();}
  assert.equal(calls,4);assert.equal(timers.size,0);assert.equal(states.at(-1)?.state,"error");
  selection.stop();
  const denied=createDeviceHostSelection({open:async()=>{throw Object.assign(new Error("denied"),{status:403});}},state=>states.push(state));
  denied.select(input());await tick();assert.equal(timers.size,0);assert.equal(states.at(-1)?.state,"error");denied.stop();
 }finally{globalThis.setTimeout=originalSet;globalThis.clearTimeout=originalClear;}
});
