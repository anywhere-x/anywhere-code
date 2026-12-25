import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { terminate } from "../src/lifecycle";

/**最小 ChildProcess 替身：记录 kill 信号、可手动宣告退出。 */
class FakeChild extends EventEmitter {
  /**模拟 pid：未设置时 terminate 走 child.kill 兜底（无组可寻）。 */
  pid?: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killSignals: string[] = [];

  constructor(pid?: number) {
    super();
    this.pid = pid;
  }

  asChild(): ChildProcess {
    return this as unknown as ChildProcess;
  }

  kill(signal?: string): boolean {
    this.killSignals.push(signal ?? "SIGTERM");
    return true;
  }

  /**宣告进程退出（kill -9 场景 signalCode 置位、exitCode 保持 null）。 */
  exit(bySignal = false): void {
    if (bySignal) this.signalCode = "SIGKILL";
    else this.exitCode = 0;
    this.emit("exit", this.exitCode, this.signalCode);
  }
}

const tick = () => new Promise((r) => setImmediate(r));

/** Pure POSIX state-machine cases use FakeChild and mocked signals on every host. */
function posixTest(name: string, run: () => Promise<void>): void {
  it(name, async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...descriptor, value: "darwin" });
    try { await run(); }
    finally { Object.defineProperty(process, "platform", descriptor); }
  });
}

/**临时替换 process.kill 并收集调用（组信号断言用）。 */
function mockProcessKill(
  impl: (pid: number | NodeJS.Signals, signal?: NodeJS.Signals | number) => boolean,
): { calls: Array<{ pid: number | NodeJS.Signals; signal: string | number }>; restore: () => void } {
  const real = process.kill;
  const calls: Array<{ pid: number | NodeJS.Signals; signal: string | number }> = [];
  process.kill = (pid, signal) => {
    calls.push({ pid, signal: signal ?? "SIGTERM" });
    impl(pid, signal as NodeJS.Signals | number | undefined);
    return true;
  };
  return { calls, restore: () => void (process.kill = real) };
}

describe("terminate SIGTERM → 等待 → SIGKILL 升级", () => {
  posixTest("SIGTERM 后优雅退出：不升级 SIGKILL", async () => {
    const child = new FakeChild();
    const p = terminate(child.asChild(), {
      graceMs: 5_000,
      sleep: () => new Promise<void>(() => {}), // 永不超时
    });
    child.exit(); // SIGTERM 生效
    await p;
    assert.deepEqual(child.killSignals, ["SIGTERM"]);
  });

  posixTest("宽限期内不退出：超时升级 SIGKILL 并等其退出", async () => {
    const child = new FakeChild();
    const p = terminate(child.asChild(), {
      graceMs: 5_000,
      sleep: async () => {}, // 立即视为超时
    });
    await tick();
    assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
    child.exit(true); // SIGKILL 送达
    await p;
    assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  });

  it("已正常退出的进程：不发任何信号", async () => {
    const child = new FakeChild();
    child.exitCode = 0;
    await terminate(child.asChild(), { sleep: async () => {} });
    assert.deepEqual(child.killSignals, []);
  });

  it("已被信号杀死的进程（exitCode=null/signalCode 置位）：不发任何信号", async () => {
    const child = new FakeChild();
    child.signalCode = "SIGKILL";
    await terminate(child.asChild(), { sleep: async () => {} });
    assert.deepEqual(child.killSignals, []);
  });

  it("undefined 句柄：no-op", async () => {
    await terminate(undefined);
  });
});

describe("terminate 进程组信号（负 pid，覆盖孙进程）", () => {
  posixTest("SIGTERM/SIGKILL 均对进程组发送：process.kill(-pid, signal)", async () => {
    const child = new FakeChild(4321);
    const mock = mockProcessKill(() => true);
    try {
      const p = terminate(child.asChild(), {
        graceMs: 5_000,
        sleep: async () => {}, // 立即超时 → 升级 SIGKILL
      });
      await tick(); // 让 SIGTERM 发出、宽限超时、SIGKILL 发出
      child.exit(true); // 组信号送达
      await p;
    } finally {
      mock.restore();
    }
    assert.deepEqual(
      mock.calls.map((c) => [c.pid, c.signal]),
      [
        [-4321, "SIGTERM"],
        [-4321, "SIGKILL"],
      ],
    );
    // 组信号成功直达，不再回退 child.kill
    assert.deepEqual(child.killSignals, []);
  });

  posixTest("组信号抛 ESRCH（组 leader 已退出）：回退直接 pid 的 child.kill", async () => {
    const child = new FakeChild(9999);
    const mock = mockProcessKill(() => {
      const e = new Error("kill ESRCH") as NodeJS.ErrnoException;
      e.code = "ESRCH";
      throw e;
    });
    try {
      const p = terminate(child.asChild(), {
        graceMs: 5_000,
        sleep: () => new Promise<void>(() => {}), // 永不超时
      });
      child.exit(); // 回退的 SIGTERM 生效
      await p;
    } finally {
      mock.restore();
    }
    assert.deepEqual(child.killSignals, ["SIGTERM"]);
  });
});
