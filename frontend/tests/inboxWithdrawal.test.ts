import assert from "node:assert/strict";
import test from "node:test";
import { createInboxWithdrawal } from "../src/components/chat/inboxWithdrawal";

function fixture() {
  const events: unknown[] = [];
  let allowed = true, unread = true, identity = "main", arrival = 4;
  let release!: (value: { status: "withdrawn" | "not_found" }) => void;
  let reject!: (error: Error) => void;
  const request = new Promise<{ status: "withdrawn" | "not_found" }>((resolve, fail) => { release = resolve; reject = fail; });
  const controller = createInboxWithdrawal({
    allowed: () => allowed,
    identity: () => identity,
    unreadArrival: () => unread ? arrival : undefined,
    withdraw: async (id, arrival) => { events.push(["request", id, arrival]); return request; },
    prepareRecovery: (id) => () => { events.push(["draft", id]); },
    onMissing: () => { events.push("missing"); },
    onError: (error) => { events.push(error); },
  });
  return { controller, events, release, reject,
    setAllowed: (value: boolean) => { allowed = value; },
    setUnread: (value: boolean) => { unread = value; },
    setArrival: (value: number) => { arrival = value; },
    switchIdentity: () => { identity = "other"; },
  };
}

test("撤回必须有主会话授权且消息仍未读", async () => {
  const f = fixture();
  f.setAllowed(false); await f.controller.withdraw("r");
  f.setAllowed(true); f.setUnread(false); await f.controller.withdraw("r");
  assert.deepEqual(f.events, []);
});

test("共享controller在动态授权撤销后拒绝已绑定的旧动作", async () => {
  const f = fixture(), action = () => f.controller.withdraw("same-unread")
  f.setAllowed(false); await action()
  assert.deepEqual(f.events, [])
  f.setAllowed(true)
  const task = action()
  assert.deepEqual(f.events, [["request", "same-unread", 4]])
  f.release({ status: "withdrawn" }); await task
  const accepted = [...f.events]
  f.setAllowed(false); await action()
  assert.deepEqual(f.events, accepted, "不依赖按钮卸载或服务端rev即可拒绝过期动作")
})

test("恢复准备失败先报告错误且不发送撤回请求，释放请求锁", async () => {
  const events: string[] = [];
  const withdrawal = createInboxWithdrawal({ allowed: () => true, identity: () => "side",
    unreadArrival: () => 4,
    prepareRecovery: () => { throw new Error("draft not initialized"); },
    withdraw: async () => { events.push("withdraw"); return { status: "withdrawn" }; },
    onMissing() {},
    onError: error => events.push((error as Error).message),
  });
  await withdrawal.withdraw("queued");
  assert.deepEqual(events, ["draft not initialized"]);
  assert.equal(withdrawal.of("queued").value, false);
});

test("撤回回执先到时继续阻止同一动作，直到收件箱确认移除", async () => {
  const f = fixture();
  const first = f.controller.withdraw("r");
  assert.equal(f.controller.of("r").value, true);
  await f.controller.withdraw("r");
  assert.deepEqual(f.events, [["request", "r", 4]]);
  f.release({ status: "withdrawn" }); await first;
  await f.controller.withdraw("r");
  assert.deepEqual(f.events, [["request", "r", 4], ["draft", "r"]]);
  assert.equal(f.controller.of("r").value, true, "等待已撤回消息从收件箱移除");
  f.setUnread(false);
  f.controller.reconcile();
  assert.equal(f.controller.of("r").value, false);
});

test("not_found 只显示提示，不恢复草稿", async () => {
  const f = fixture(); const task = f.controller.withdraw("r");
  f.release({ status: "not_found" }); await task;
  await f.controller.withdraw("r");
  assert.deepEqual(f.events, [["request", "r", 4], "missing"]);
  f.setUnread(false);
  f.controller.reconcile();
  assert.equal(f.controller.of("r").value, false);
});

test("撤回失败显示原错误并释放锁", async () => {
  const f = fixture(); const task = f.controller.withdraw("r");
  const error = new Error("already consumed"); f.reject(error); await task;
  assert.deepEqual(f.events, [["request", "r", 4], error]);
  assert.equal(f.controller.of("r").value, false);
});

test("卸载后不提示，且拒绝新的撤回请求", async () => {
  for (const fail of [false, true]) {
    const f = fixture(); const task = f.controller.withdraw("r");
    f.controller.dispose();
    if (fail) f.reject(new Error("late failure")); else f.release({ status: "not_found" });
    await task; await f.controller.withdraw("another");
    assert.deepEqual(f.events, [["request", "r", 4]]);
    assert.equal(f.controller.of("r").value, false);
  }
});

test("切换会话后旧请求不显示过期提示", async () => {
  const f = fixture(); const task = f.controller.withdraw("r");
  f.switchIdentity(); f.release({ status: "not_found" }); await task;
  assert.deepEqual(f.events, [["request", "r", 4]]);
  assert.equal(f.controller.of("r").value, false);
});

test("同号新输入出现后，旧卡撤回继续使用原到达序号", async () => {
  const f = fixture();
  const task = f.controller.withdraw("r", "inbox:4");
  f.setArrival(5);
  f.release({ status: "not_found" });
  await task;
  assert.deepEqual(f.events, [["request", "r", 4], "missing"]);
  assert.equal(f.controller.of("r", "inbox:4").value, false);
  assert.equal(f.controller.of("r", "inbox:5").value, false);
});
