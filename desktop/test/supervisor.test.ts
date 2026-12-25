import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { ChildSupervisor } from "../src/supervisor";

/**最小 ChildProcess 替身：只需 exit 事件与存活状态。 */
class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  asChild(): ChildProcess {
    return this as unknown as ChildProcess;
  }

  die(): void {
    this.exitCode = 1;
    this.emit("exit", 1, null);
  }
}

/**手动控制的 sleep：记录排定时长，测试逐个 resolve 驱动退避节奏。 */
function manualSleep() {
  const pending: Array<{ ms: number; resolve: () => void }> = [];
  return {
    sleep: (ms: number) =>
      new Promise<void>((resolve) => pending.push({ ms, resolve })),
    /**resolve 最早一次等待并让后续续体跑到下一个 await。 */
    async flush(): Promise<number> {
      const head = pending.shift();
      if (!head) throw new Error("没有待 resolve 的退避等待");
      head.resolve();
      await new Promise((r) => setImmediate(r));
      return head.ms;
    },
    get size(): number {
      return pending.length;
    },
  };
}

function makeSupervisor(
  respawnSequence: FakeChild[],
  hooks: {
    delays?: number[];
    onGiveUp?: (info: { restarts: number }) => void;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
) {
  let respawnCount = 0;
  const observedDelays: number[] = [];
  const sup = new ChildSupervisor({
    label: "test",
    delays: hooks.delays ?? [10, 20, 30],
    stableUptimeMs: 60_000,
    sleep: hooks.sleep,
    now: hooks.now ?? (() => 0),
    respawn: () => {
      const next = respawnSequence[respawnCount];
      if (!next) throw new Error("respawn 次数超出预期");
      respawnCount += 1;
      return next.asChild();
    },
    onRestart: ({ delayMs }) => observedDelays.push(delayMs),
    onGiveUp: hooks.onGiveUp,
  });
  return { sup, getRespawnCount: () => respawnCount, observedDelays };
}

describe("ChildSupervisor 退避重启", () => {
  it("意外退出按 2/4/8（此处 10/20/30）退避重启，耗尽后放弃", async () => {
    const m = manualSleep();
    let giveUps = 0;
    let gaveUpRestarts = -1;
    const initial = new FakeChild();
    const respawns = [new FakeChild(), new FakeChild(), new FakeChild()];
    const { sup, getRespawnCount } = makeSupervisor(respawns, {
      sleep: m.sleep,
      onGiveUp: (info) => {
        giveUps += 1;
        gaveUpRestarts = info.restarts;
      },
    });

    sup.watch(initial.asChild());
    initial.die();
    assert.equal(await m.flush(), 10);
    respawns[0].die();
    assert.equal(await m.flush(), 20);
    respawns[1].die();
    assert.equal(await m.flush(), 30);
    // 三次重启已用尽：第 4 次退出不再等待、不再拉起，直接放弃。
    respawns[2].die();
    assert.equal(m.size, 0);

    assert.equal(getRespawnCount(), 3);
    assert.equal(giveUps, 1);
    assert.equal(gaveUpRestarts, 3);
  });

  it("稳定运行 60s 后退出：重启计数归零，退避从头开始", async () => {
    const m = manualSleep();
    let now = 0;
    const initial = new FakeChild();
    const respawned = new FakeChild();
    const { sup, observedDelays } = makeSupervisor([respawned], {
      sleep: m.sleep,
      now: () => now,
    });

    sup.watch(initial.asChild());
    initial.die(); // uptime 0 → 计数 1
    await m.flush();
    now = 61_000; // 第二个进程稳定运行超阈值后退出
    respawned.die(); // 计数归零 → 又是第 1 档
    assert.deepEqual(observedDelays, [10, 10]);
  });

  it("stop() 后退出不重启（手动退出流程）", async () => {
    const { sleep } = manualSleep();
    let giveUps = 0;
    const child = new FakeChild();
    const { sup, getRespawnCount } = makeSupervisor([], {
      sleep,
      onGiveUp: () => {
        giveUps += 1;
      },
    });

    sup.watch(child.asChild());
    sup.stop();
    child.die(); // stop 已摘除监听
    await new Promise((r) => setImmediate(r));
    assert.equal(getRespawnCount(), 0);
    assert.equal(giveUps, 0);
  });

  it("退避等待期间 stop()：等待被取消，不拉起新进程", async () => {
    const { sleep } = manualSleep();
    let giveUps = 0;
    const child = new FakeChild();
    const { sup, getRespawnCount } = makeSupervisor([], {
      sleep,
      onGiveUp: () => {
        giveUps += 1;
      },
    });

    sup.watch(child.asChild());
    child.die(); // 进入退避等待
    sup.stop(); // app quit：取消等待
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(getRespawnCount(), 0);
    assert.equal(giveUps, 0);
  });

  it("respawn 抛错：立即放弃并回调 onGiveUp", async () => {
    const { sleep, flush } = manualSleep();
    let giveUps = 0;
    let gaveUpRestarts = -1;
    const failing = new ChildSupervisor({
      label: "test",
      delays: [10],
      sleep,
      respawn: () => {
        throw new Error("spawn ENOENT");
      },
      onGiveUp: (info) => {
        giveUps += 1;
        gaveUpRestarts = info.restarts;
      },
    });
    const child = new FakeChild();
    failing.watch(child.asChild());
    child.die();
    await flush();
    assert.equal(giveUps, 1);
    assert.equal(gaveUpRestarts, 1);
  });
});


describe("spawn 失败形态与双事件去重", () => {
  it("仅 error 事件（spawn ENOENT 无 exit）也触发退出处理而非挂死", async () => {
    const child2 = new FakeChild();
    const { sup } = makeSupervisor([child2]);
    const first = new FakeChild();
    sup.watch(first.asChild());
    // 只发 error（Node 对 spawn ENOENT 不发 exit 的形态）
    first.emit("error", new Error("spawn ENOENT"));
    await new Promise((r) => setImmediate(r));
    assert.ok(
      sup.restartCount >= 1,
      "error 事件应被当作意外退出处理（安排重启）",
    );
    sup.stop();
  });

  it("替换进程后摘除旧进程的 close/error 监听，迟到事件不重启新进程", async () => {
    const m = manualSleep();
    const first = new FakeChild();
    const replacement = new FakeChild();
    const next = new FakeChild();
    const { sup, getRespawnCount } = makeSupervisor([replacement, next], {
      sleep: m.sleep,
    });

    sup.watch(first.asChild());
    first.emit("error", new Error("old process"));
    await m.flush();
    assert.equal(getRespawnCount(), 1);

    // replacement 已接管；旧句柄的 close/error 必须完全无效。
    first.emit("close", 1, null);
    assert.equal(first.listenerCount("exit"), 0);
    assert.equal(first.listenerCount("close"), 0);
    assert.equal(first.listenerCount("error"), 0);
    assert.equal(sup.restartCount, 1);
    assert.equal(getRespawnCount(), 1);

    sup.stop();
  });

  it("exit 与 close 双事件只处理一次", async () => {
    const child2 = new FakeChild();
    const { sup } = makeSupervisor([child2]);
    const first = new FakeChild();
    sup.watch(first.asChild());
    first.exitCode = 1;
    first.emit("exit", 1, null);
    first.emit("close", 1, null);
    assert.equal(sup.restartCount, 1, "双事件不得双计");
    sup.stop();
  });
});
