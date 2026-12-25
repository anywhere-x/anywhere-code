import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, ref } from "vue";
import { useContextDistribution } from "../src/composables/useContextDistribution";
import type { ContextDistributionIdentity, ContextTokenDistribution } from "../src/api";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function value(total: number): ContextTokenDistribution {
  return { basis: "usage", total_estimated: total, parts: [{ kind: "context", tokens_estimated: total }], unattributed_tokens: 0, complete: true };
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };

function fixture(active = true) {
  const enabled = ref(active);
  const identity = ref<ContextDistributionIdentity | null>({ sessionId: "s", agentId: "a", revision: 1 });
  const requests: Array<{ identity: ContextDistributionIdentity; task: ReturnType<typeof deferred<ContextTokenDistribution | null>> }> = [];
  const inFlight = new Map<string, number>();
  const peakInFlight = new Map<string, number>();
  const scope = effectScope();
  const state = scope.run(() => useContextDistribution(() => identity.value, () => enabled.value, id => {
    const task = deferred<ContextTokenDistribution | null>();
    const key = JSON.stringify([id.sessionId, id.agentId]);
    const active = (inFlight.get(key) ?? 0) + 1;
    inFlight.set(key, active);
    peakInFlight.set(key, Math.max(peakInFlight.get(key) ?? 0, active));
    const finish = () => { inFlight.set(key, inFlight.get(key)! - 1); };
    void task.promise.then(finish, finish);
    requests.push({ identity: id, task });
    return task.promise;
  }))!;
  function revision(revision: number) { identity.value = { ...identity.value!, revision }; }
  return { enabled, identity, requests, state, scope, revision, inFlight, peakInFlight };
}

test("不可见时不读取；关闭使晚到结果失效且取消待补读", async () => {
  const f = fixture(false);
  assert.equal(f.requests.length, 0);
  await f.state.refresh();
  assert.equal(f.requests.length, 0);
  f.enabled.value = true;
  assert.deepEqual(f.requests[0].identity, { sessionId: "s", agentId: "a", revision: 1 });
  f.revision(2);
  const pending = f.state.refresh();
  f.enabled.value = false;
  await pending;
  f.revision(3);
  f.requests[0].task.resolve(value(10));
  await tick();
  assert.equal(f.requests.length, 1);
  assert.equal(f.state.distribution.value, null);
  assert.equal(f.state.loading.value, false);
  f.scope.stop();
});

test("A→B→A 等待第一次 A 完成后补读，旧展示代次结果与错误不能发布", async () => {
  const f = fixture();
  f.identity.value = { sessionId: "s", agentId: "b", revision: 1 };
  f.identity.value = { sessionId: "s", agentId: "a", revision: 2 };
  assert.equal(f.requests.length, 2);
  f.requests[0].task.resolve(value(1));
  f.requests[1].task.reject(new Error("old"));
  await tick();
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.requests[2].identity, { sessionId: "s", agentId: "a", revision: 2 });
  assert.equal(f.state.distribution.value, null);
  assert.equal(f.state.error.value, "");
  assert.equal(f.state.loading.value, true);
  f.requests[2].task.resolve(value(3));
  await tick();
  assert.equal(f.state.distribution.value?.total_estimated, 3);
  assert.deepEqual([...f.peakInFlight.values()], [1, 1]);
  f.scope.stop();
});

test("慢响应下反复 A→B→A，各身份实际在途始终最多一个且只补读当前代次", async () => {
  const f = fixture();
  const select = (agentId: string, revision: number) => {
    f.identity.value = { sessionId: "s", agentId, revision };
  };
  const latest = (agentId: string) => f.requests.filter(request => request.identity.agentId === agentId).at(-1)!;
  select("b", 1);
  select("a", 1);
  for (let round = 1; round <= 6; round++) {
    const count = f.requests.length;
    for (let revision = 1; revision <= 20; revision++) {
      select("b", revision);
      select("a", revision);
    }
    assert.equal(f.requests.length, count);
    latest("a").task.resolve(value(round));
    await tick();
    assert.equal(f.requests.length, count + 1);
    assert.equal(latest("a").identity.revision, 20);
    assert.equal(f.state.distribution.value, null);
    select("b", round);
    latest("b").task.reject(new Error("old generation"));
    await tick();
    assert.equal(f.requests.length, count + 2);
    assert.equal(f.state.error.value, "");
    assert.equal(f.state.loading.value, true);
    select("a", round);
    assert.deepEqual([...f.peakInFlight.values()], [1, 1]);
  }
  const before = f.requests.length;
  latest("b").task.resolve(value(100));
  await tick();
  assert.equal(f.requests.length, before);
  assert.equal(f.state.distribution.value, null);
  latest("a").task.reject(new Error("old A generation"));
  await tick();
  assert.equal(f.requests.length, before + 1);
  assert.equal(f.state.error.value, "");
  latest("a").task.resolve(value(200));
  await tick();
  assert.equal(f.state.distribution.value?.total_estimated, 200);
  assert.equal(f.state.loading.value, false);
  assert.deepEqual([...f.inFlight.values()], [0, 0]);
  assert.deepEqual([...f.peakInFlight.values()], [1, 1]);
  f.scope.stop();
});

test("相同身份与版本的新快照不产生重复补读", async () => {
  const f = fixture();
  f.identity.value = { ...f.identity.value! };
  f.requests[0].task.resolve(value(10));
  await tick();
  f.identity.value = { ...f.identity.value! };
  assert.equal(f.requests.length, 1);
  assert.equal(f.state.distribution.value?.total_estimated, 10);
  assert.equal(f.state.loading.value, false);
  f.scope.stop();
});

test("突发版本更新合并为一次最新版本补读，慢响应仍先发布", async () => {
  const f = fixture();
  for (let revision = 2; revision <= 100; revision++) f.revision(revision);
  assert.equal(f.requests.length, 1);
  f.requests[0].task.resolve(value(1));
  await tick();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].identity.revision, 100);
  assert.equal(f.state.loading.value, true);
  assert.equal(f.state.distribution.value?.total_estimated, 1);
  f.requests[1].task.resolve(value(100));
  await tick();
  assert.equal(f.state.distribution.value?.total_estimated, 100);
  assert.equal(f.state.loading.value, false);
  assert.equal(f.requests.length, 2);
  f.scope.stop();
});

test("持续版本变化不饿死可用响应，同身份刷新保留上次分布", async () => {
  const f = fixture();
  for (let index = 0; index < 4; index++) {
    f.revision(index * 2 + 2);
    f.revision(index * 2 + 3);
    assert.equal(f.requests.length, index + 1);
    f.requests[index].task.resolve(value(index + 1));
    await tick();
    assert.equal(f.state.distribution.value?.total_estimated, index + 1);
    assert.equal(f.state.loading.value, true);
  }
  f.requests[4].task.resolve(value(5));
  await tick();
  f.revision(20);
  assert.equal(f.state.distribution.value?.total_estimated, 5);
  assert.equal(f.state.loading.value, true);
  f.requests[5].task.resolve(value(6));
  await tick();
  assert.equal(f.state.loading.value, false);
  f.scope.stop();
});

test("读取失败保留有效分布，手动重试的 Promise 等到结果发布", async () => {
  const f = fixture();
  f.requests[0].task.resolve(value(10));
  await tick();
  const failed = f.state.refresh();
  assert.equal(f.state.loading.value, true);
  assert.equal(f.state.distribution.value?.total_estimated, 10);
  f.requests[1].task.reject(new Error("network"));
  await failed;
  assert.equal(f.state.error.value, "分布读取失败");
  assert.equal(f.state.loading.value, false);
  assert.equal(f.state.distribution.value?.total_estimated, 10);
  const retry = f.state.refresh();
  assert.equal(f.state.error.value, "");
  f.requests[2].task.resolve(value(20));
  await retry;
  assert.equal(f.state.distribution.value?.total_estimated, 20);
  assert.equal(f.state.loading.value, false);
  f.scope.stop();
});

test("失败后仍执行合并补读且恢复错误态", async () => {
  const f = fixture();
  f.revision(2);
  f.requests[0].task.reject(new Error("network"));
  await tick();
  assert.equal(f.requests.length, 2);
  assert.equal(f.state.error.value, "");
  assert.equal(f.state.loading.value, true);
  f.requests[1].task.resolve(value(2));
  await tick();
  assert.equal(f.state.distribution.value?.total_estimated, 2);
  assert.equal(f.state.error.value, "");
  f.scope.stop();
});

test("手动并发刷新共用补读 Promise，后续更新不会无限延长已完成调用", async () => {
  const f = fixture();
  const first = f.state.refresh();
  const second = f.state.refresh();
  assert.equal(first, second);
  let settled = false;
  void first.then(() => { settled = true; });
  f.requests[0].task.resolve(value(1));
  await tick();
  assert.equal(settled, false);
  assert.equal(f.requests.length, 2);
  f.revision(2);
  f.requests[1].task.resolve(value(2));
  await first;
  assert.equal(f.state.distribution.value?.total_estimated, 2);
  assert.equal(f.requests.length, 3);
  assert.equal(f.state.loading.value, true);
  f.requests[2].task.resolve(value(3));
  await tick();
  f.scope.stop();
});

test("关闭保留已读值，重开不与未结束的读取并发且旧结果不发布", async () => {
  const f = fixture();
  f.requests[0].task.resolve(value(10));
  await tick();
  const cancelled = f.state.refresh();
  f.enabled.value = false;
  await cancelled;
  assert.equal(f.state.distribution.value?.total_estimated, 10);
  assert.equal(f.state.loading.value, false);
  f.enabled.value = true;
  f.revision(3);
  assert.equal(f.requests.length, 2);
  assert.equal(f.state.loading.value, true);
  f.requests[1].task.resolve(value(20));
  await tick();
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests[2].identity.revision, 3);
  assert.equal(f.state.distribution.value?.total_estimated, 10);
  f.requests[2].task.resolve(value(30));
  await tick();
  assert.equal(f.state.distribution.value?.total_estimated, 30);
  f.scope.stop();
});

test("身份切换立即清空缓存、错误和无效身份的加载态", async () => {
  const f = fixture();
  f.requests[0].task.resolve(value(10));
  await tick();
  f.identity.value = { sessionId: "other", agentId: "a", revision: 1 };
  assert.equal(f.state.distribution.value, null);
  f.requests[1].task.reject(new Error("network"));
  await tick();
  assert.equal(f.state.error.value, "分布读取失败");
  f.identity.value = { sessionId: "other", agentId: "b", revision: 1 };
  assert.equal(f.state.error.value, "");
  const pending = f.state.refresh();
  f.identity.value = null;
  await pending;
  assert.equal(f.state.loading.value, false);
  assert.equal(f.state.distribution.value, null);
  await f.state.refresh();
  assert.equal(f.requests.length, 3);
  f.requests[2].task.resolve(value(30));
  await tick();
  assert.equal(f.state.distribution.value, null);
  f.scope.stop();
});

test("读取失败和无配置不伪造零分布，重试成功后恢复", async () => {
  const f = fixture();
  f.requests[0].task.reject(new Error("network"));
  await tick();
  assert.equal(f.state.error.value, "分布读取失败");
  assert.equal(f.state.distribution.value, null);
  const empty = f.state.refresh();
  f.requests[1].task.resolve(null);
  await empty;
  assert.equal(f.state.error.value, "");
  assert.equal(f.state.distribution.value, null);
  const zero = f.state.refresh();
  f.requests[2].task.resolve(value(0));
  await zero;
  assert.equal(f.state.distribution.value?.total_estimated, 0);
  f.scope.stop();
});

test("卸载释放可见性监听并结算刷新，晚到响应和后续操作不再读取或写入", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  const listeners = new Set<() => void>();
  const documentStub = {
    hidden: false,
    addEventListener: (name: string, listener: () => void) => { if (name === "visibilitychange") listeners.add(listener); },
    removeEventListener: (name: string, listener: () => void) => { if (name === "visibilitychange") listeners.delete(listener); },
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: documentStub });
  const f = fixture();
  try {
    assert.equal(listeners.size, 1);
    documentStub.hidden = true;
    for (const listener of listeners) listener();
    assert.equal(f.requests.length, 1);
    const pending = f.state.refresh();
    f.scope.stop();
    await pending;
    assert.equal(listeners.size, 0);
    assert.equal(f.state.loading.value, false);
    f.requests[0].task.resolve(value(9));
    await tick();
    f.revision(2);
    await f.state.refresh();
    assert.equal(f.requests.length, 1);
    assert.equal(f.state.distribution.value, null);
    assert.equal(f.state.error.value, "");
  } finally {
    f.scope.stop();
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  }
});
