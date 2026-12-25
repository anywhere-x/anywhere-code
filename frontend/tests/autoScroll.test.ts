import assert from "node:assert/strict";
import test from "node:test";

/**
 * 骨架滚动控制器（`skeleton/scrollView.ts` 的 ScrollView）单测：不依赖真实 DOM，
 * 用最小可滚动容器替身 + 手动 rAF 队列驱动。锁定跟随锁只由手势/API 改写，
 * 内容与无手势 scroll 不得改锁。
 */

type FakeListener = (event: unknown) => void;

class FakeElement {
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  clientWidth = 100;
  offsetWidth = 115;
  children: FakeElement[] = [];
  style: Record<string, string> = {};
  parentElement: FakeElement | null = null;
  ownerDocument = { defaultView: null };
  private listeners = new Map<string, Set<FakeListener>>();

  constructor(scrollHeight = 0, clientHeight = 0) {
    this.scrollHeight = scrollHeight;
    this.clientHeight = clientHeight;
  }

  addEventListener(type: string, fn: FakeListener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: FakeListener): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string, event: Record<string, unknown> = {}): void {
    for (const fn of Array.from(this.listeners.get(type) ?? [])) {
      fn({ target: this, ...event });
    }
  }

  getBoundingClientRect() {
    return { top: 0, right: 100, bottom: this.clientHeight, left: 0 };
  }

  /**改变内容高度（模拟流式追加/迟到布局）；不主动动 scrollTop。 */
  grow(delta: number): void {
    this.scrollHeight += delta;
  }
}

// === rAF 手动队列 ===
const rafQueue: Array<{ id: number; fn: () => void }> = [];
let rafSeq = 0;

function flushFrames(count = 20): void {
  for (let i = 0; i < count; i++) {
    const batch = rafQueue.splice(0, rafQueue.length);
    if (batch.length === 0) return;
    for (const item of batch) item.fn();
  }
}

// === 全局替身 ===
const globalScope = globalThis as unknown as Record<string, unknown>;
globalScope.requestAnimationFrame = (fn: () => void): number => {
  rafSeq += 1;
  rafQueue.push({ id: rafSeq, fn });
  return rafSeq;
};
globalScope.cancelAnimationFrame = (id: number): void => {
  const idx = rafQueue.findIndex((item) => item.id === id);
  if (idx >= 0) rafQueue.splice(idx, 1);
};

const windowListeners = new Map<string, Set<FakeListener>>();
globalScope.window = {
  addEventListener(type: string, fn: FakeListener) {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type)!.add(fn);
  },
  removeEventListener(type: string, fn: FakeListener) {
    windowListeners.get(type)?.delete(fn);
  },
};
function emitWindow(type: string, event: Record<string, unknown> = {}): void {
  for (const fn of Array.from(windowListeners.get(type) ?? [])) fn(event);
}

globalScope.HTMLElement = FakeElement;
globalScope.Element = FakeElement;
class FakeWheelEvent {
  static DOM_DELTA_LINE = 1;
  static DOM_DELTA_PAGE = 2;
}
globalScope.WheelEvent = FakeWheelEvent;

/**observer 替身：记录回调，测试里手动触发内容变化通知。 */
const observerCallbacks: Array<() => void> = [];
class FakeObserver {
  constructor(cb: (...args: unknown[]) => void) {
    observerCallbacks.push(() => cb([], this));
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalScope.ResizeObserver = FakeObserver;
globalScope.MutationObserver = FakeObserver;

/**模拟"DOM 内容发生变化"——观察器回调触发控制器的内容变化调度。 */
function notifyContentChange(): void {
  for (const cb of observerCallbacks) cb();
}

const { ScrollView } = await import("@anywhere-x/conversation-skeleton");

function makeController(scrollHeight: number, clientHeight: number) {
  observerCallbacks.length = 0;
  const el = new FakeElement(scrollHeight, clientHeight);
  const controller = new ScrollView();
  controller.attach(el as unknown as HTMLElement);
  flushFrames();
  return { el, controller };
}

function wheel(el: FakeElement, deltaY: number, target: FakeElement = el): void {
  el.emit("wheel", { deltaY, deltaMode: 0, target });
}

test("attach 后持续钉底，吸收迟到布局（首屏不停在半中间）", () => {
  const { el, controller } = (() => {
    observerCallbacks.length = 0;
    const element = new FakeElement(1000, 400);
    const ctrl = new ScrollView();
    ctrl.attach(element as unknown as HTMLElement);
    return { el: element, controller: ctrl };
  })();
  assert.equal(el.scrollTop, 600, "首帧同步贴底");
  // markdown / 图片 / content-visibility 估高转真实：挂载后若干帧继续增高。
  el.grow(500);
  flushFrames(40);
  assert.equal(el.scrollTop, 1100);
  el.grow(300);
  flushFrames(40);
  assert.equal(el.scrollTop, 1400, "迟到增高后仍应贴底");
  controller.detach();
});

test("异步首屏和迟到布局在下一帧直接贴底，不经过缓动中间位置", () => {
  const el = new FakeElement(0, 400);
  const controller = new ScrollView();
  controller.attach(el as unknown as HTMLElement);
  flushFrames(1);
  el.grow(5000);
  flushFrames(1);
  assert.equal(el.scrollTop, 4600, "异步历史填入后首帧就应到达底部");
  el.grow(1200);
  flushFrames(1);
  assert.equal(el.scrollTop, 5800, "迟到布局不能重新播放滚动动画");
  el.clientHeight = 300;
  flushFrames(1);
  assert.equal(el.scrollTop, 5900, "视口缩小仍直接贴底");
  controller.detach();
});

test("主动置底只缓动到首次贴底，之后内容增长恢复立即跟随", () => {
  const { el, controller } = makeController(2000, 400);
  controller.releaseFollow();
  el.scrollTop = 100;
  controller.scrollToBottom();
  flushFrames(1);
  assert.ok(el.scrollTop > 100 && el.scrollTop < 1600, "主动置底仍保留动画");
  flushFrames(40);
  assert.equal(el.scrollTop, 1600);
  el.grow(1000);
  flushFrames(1);
  assert.equal(el.scrollTop, 2600, "已到达底部后不再延续缓动");

  controller.releaseFollow();
  el.scrollTop = 100;
  controller.scrollToBottom();
  flushFrames(1);
  controller.scrollToBottom(true);
  assert.equal(el.scrollTop, 2600);
  el.grow(500);
  flushFrames(1);
  assert.equal(el.scrollTop, 3100, "立即置底应取消先前的缓动模式");
  controller.detach();
});

test("锁开时跟随循环常驻，但已贴底不写 scrollTop；锁关即停", () => {
  const { el, controller } = makeController(1000, 400);
  assert.ok(rafQueue.length > 0, "贴底后循环必须还在跑（这就是'一直保持最底部'）");
  const before = el.scrollTop;
  flushFrames(5);
  assert.equal(el.scrollTop, before, "已贴底时不得反复写 scrollTop");
  assert.ok(rafQueue.length > 0, "循环不得自己退出");

  // 用户上滚 → 锁关 → 循环必须立刻停，且此后不再排帧。
  wheel(el, -200);
  el.scrollTop = 100;
  flushFrames(40);
  assert.equal(rafQueue.length, 0, "锁关后不得继续空转");
  assert.equal(el.scrollTop, 100, "锁关后不得回写 scrollTop");
  controller.detach();
});

test("内容增高不依赖任何观察器通知（回归：刷新后不跟到底）", () => {
  const { el, controller } = makeController(1000, 400);
  // 不触发 ResizeObserver / MutationObserver，只让内容变高。
  el.grow(400);
  flushFrames(40);
  assert.equal(el.scrollTop, 1000, "锁开时无需通知也应贴到新底部");
  controller.detach();
});

test("容器自身高度变化后自愈（窗口缩放/分栏/底栏换挡）", () => {
  const { el, controller } = makeController(1000, 400);
  assert.equal(el.scrollTop, 600);
  // 容器变矮：目标底部随之变化，旧实现没有任何观察器会知道这件事。
  el.clientHeight = 300;
  flushFrames(40);
  assert.equal(el.scrollTop, 700, "容器尺寸变化后仍应贴底");
  // 容器变高：浏览器会在重排时把 scrollTop 钳到新上限（替身不会，手动对齐）。
  el.clientHeight = 500;
  el.scrollTop = Math.min(el.scrollTop, el.scrollHeight - el.clientHeight);
  flushFrames(40);
  assert.equal(el.scrollTop, 500);
  controller.detach();
});

test("独立滚动条拖动先释放跟随，拖到历史后内容增长与视口收缩不得抢回", () => {
  const { el, controller } = makeController(2000, 500);
  controller.beginUserScroll();
  assert.equal(controller.state.stuck, false);
  el.scrollTop = 400;
  el.emit("scroll");
  el.grow(300);
  el.clientHeight = 300;
  flushFrames(40);
  assert.equal(el.scrollTop, 400);
  controller.endUserScroll();
  assert.equal(controller.state.stuck, false);
  assert.equal(controller.state.showScrollButton, true);
  controller.detach();
});

test("独立滚动条结束时由同一底部阈值恢复跟随，后续尺寸和内容变化继续贴底", () => {
  const { el, controller } = makeController(2000, 500);
  controller.beginUserScroll();
  el.scrollTop = 1440;
  el.emit("scroll");
  flushFrames(4);
  assert.equal(controller.state.stuck, false, "拖动尚未结束，即使接近底部也不得抢回");
  controller.endUserScroll();
  assert.equal(controller.state.stuck, true);
  el.clientHeight = 300;
  el.grow(200);
  flushFrames(40);
  assert.equal(el.scrollTop, 1900);
  assert.equal(controller.state.showScrollButton, false);
  controller.detach();
  controller.endUserScroll();
  assert.equal(rafQueue.length, 0, "卸载后结束手势不得重启跟随循环");
});

test("独立滚动条向上按键结束不因仍在底部阈值内而恢复跟随", () => {
  const { el, controller } = makeController(2000, 500);
  controller.beginUserScroll();
  el.scrollTop -= 40;
  controller.endUserScroll(false);
  flushFrames(40);
  assert.equal(el.scrollTop, 1460);
  assert.equal(controller.state.stuck, false);
  controller.beginUserScroll();
  el.scrollTop += 40;
  controller.endUserScroll(true);
  flushFrames(40);
  assert.equal(controller.state.stuck, true);
  controller.detach();
});

test("跟随动画途中的内容变化不再打断动画（回归：停在半中间且按钮不显示）", () => {
  const { el, controller } = makeController(1000, 400);
  // 用户上滚释放跟随
  wheel(el, -200);
  el.scrollTop = 100;
  assert.equal(controller.state.stuck, false);
  assert.equal(controller.state.showScrollButton, true);

  // 点击"回到底部"：缓动动画启动
  controller.scrollToBottom();
  flushFrames(1);
  const afterFirstFrame = el.scrollTop;
  assert.ok(afterFirstFrame > 100 && afterFirstFrame < 600, "应处于缓动途中");

  // 途中流式内容继续增高 → 旧实现因 scrollTop 落后而 cancel 动画，永久停在中途
  el.grow(400);
  notifyContentChange();
  el.emit("scroll");
  flushFrames(40);
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight, "应最终贴底");
  assert.equal(controller.state.stuck, true);
  assert.equal(controller.state.showScrollButton, false);
  controller.detach();
});

test("点击置底后再次流式增高继续跟随", () => {
  const { el, controller } = makeController(1000, 400);
  wheel(el, -200);
  el.scrollTop = 0;
  controller.scrollToBottom();
  flushFrames(40);
  assert.equal(el.scrollTop, 600);

  el.grow(200);
  notifyContentChange();
  flushFrames(40);
  assert.equal(el.scrollTop, 800, "贴底态下增高应继续跟随");
  controller.detach();
});

test("无手势的 scroll 不得改锁", () => {
  const { el, controller } = makeController(1000, 400);
  assert.equal(controller.state.stuck, true);

  el.scrollTop = 100;
  el.emit("scroll");
  assert.equal(controller.state.stuck, true, "外部写 scrollTop 不得释放跟随锁");
  assert.equal(controller.state.showScrollButton, false);
  controller.detach();
});

test("明确上滚释放后，scroll 与内容变化都不得擅自恢复跟随", () => {
  const { el, controller } = makeController(1000, 400);
  // 用户在底部附近小幅上滚 40px——仍在 80px 阈值内，但这是明确的上滚意图
  wheel(el, -40);
  el.scrollTop = 560;
  el.emit("scroll");
  assert.equal(controller.state.stuck, false, "阈值内的明确上滚也必须保持释放");
  assert.equal(controller.state.showScrollButton, true);

  // 后续流式内容不得把用户拽回底部
  el.grow(400);
  notifyContentChange();
  flushFrames(20);
  assert.equal(el.scrollTop, 560, "不得把用户拽回底部");
  assert.equal(controller.state.stuck, false);
  controller.detach();
});

test("键盘上翻（PageUp/Home/↑/Shift+Space）释放跟随", () => {
  for (const key of ["PageUp", "Home", "ArrowUp"]) {
    const { el, controller } = makeController(1000, 400);
    el.emit("keydown", { key });
    assert.equal(controller.state.stuck, false, `${key} 应释放跟随`);
    assert.equal(controller.state.showScrollButton, true);
    controller.detach();
  }
  const { el, controller } = makeController(1000, 400);
  el.emit("keydown", { key: " ", shiftKey: true });
  assert.equal(controller.state.stuck, false, "Shift+Space 应释放跟随");
  controller.detach();
});

test("键盘下翻到底部阈值内恢复跟随，未到底则保持释放", () => {
  const { el, controller } = makeController(1000, 400);
  el.emit("keydown", { key: "PageUp" });
  assert.equal(controller.state.stuck, false);

  // PageDown 但仍离底很远：保持释放
  el.scrollTop = 200;
  el.emit("keydown", { key: "PageDown" });
  flushFrames(2);
  assert.equal(controller.state.stuck, false, "未到底不应恢复跟随");
  assert.equal(controller.state.showScrollButton, true);

  // End 直接到底：恢复跟随
  el.scrollTop = 600;
  el.emit("keydown", { key: "End" });
  flushFrames(40);
  assert.equal(controller.state.stuck, true, "到底应恢复跟随");
  assert.equal(controller.state.showScrollButton, false);
  controller.detach();
});

test("带修饰键的按键不当作滚动（Cmd+↑ 等快捷键）", () => {
  const { el, controller } = makeController(1000, 400);
  el.emit("keydown", { key: "ArrowUp", metaKey: true });
  assert.equal(controller.state.stuck, true, "快捷键不应释放跟随");
  controller.detach();
});

test("缓动进行中的 scroll 事件不参与对账（不自己打断自己）", () => {
  const { el, controller } = makeController(1000, 400);
  wheel(el, -200);
  el.scrollTop = 100;
  controller.scrollToBottom();
  flushFrames(1);
  // 缓动仍在飞行：其逐帧写入引发的 scroll 事件此刻距底很大，
  // 不得被当成"用户离开底部"而中断跟随。
  el.emit("scroll");
  assert.equal(controller.state.stuck, true, "不应被自身滚动打断");
  assert.equal(controller.state.showScrollButton, false);
  flushFrames(40);
  assert.equal(el.scrollTop, 600, "缓动应正常收束到底");
  controller.detach();
});

test("滚动后内容变化基线刷新，贴底态不被误判为离开底部", () => {
  const { el, controller } = makeController(1000, 400);
  // 贴底跟随中，scrollHeight 因 content-visibility 估高转真实而大幅增长，
  // 滚动持续发生（跟随写入 + 原生滚动）。基线若不随滚动刷新，下一次内容
  // 变化会算出巨大的 previousBottomDistance 并误释放跟随。
  el.scrollHeight = 2000;
  el.scrollTop = 1600;
  el.emit("scroll");
  assert.equal(controller.state.stuck, true, "距底 0 应保持跟随");
  assert.equal(controller.state.showScrollButton, false);

  el.grow(100);
  notifyContentChange();
  flushFrames(40);
  assert.equal(controller.state.stuck, true, "不应被误判为离开底部");
  assert.equal(controller.state.showScrollButton, false);
  assert.equal(el.scrollTop, 1700, "应继续跟随到底");
  controller.detach();
});

test("挂载钉底窗口内的用户手势立即让位（回归：进页面几百毫秒内滚动无反应）", () => {
  observerCallbacks.length = 0;
  const el = new FakeElement(1000, 400);
  const controller = new ScrollView();
  controller.attach(el as unknown as HTMLElement);
  // 钉底 rAF 仍在飞行（尚未 flush 完 MAX_PIN_FRAMES）
  assert.ok(rafQueue.length > 0, "钉底应仍在进行");

  // 此时用户滚轮上滚：必须立刻让位，不能被钉底吞掉
  wheel(el, -120);
  assert.equal(controller.state.stuck, false, "应立即让位于用户");
  assert.equal(controller.state.showScrollButton, true);
  el.scrollTop = 100;
  flushFrames(40);
  assert.equal(el.scrollTop, 100, "钉底应已取消，不得回写 scrollTop");
  controller.detach();
});

test("钉底进行中内容继续增高，自身 scroll 事件不打断钉底", () => {
  observerCallbacks.length = 0;
  const el = new FakeElement(1000, 400);
  const controller = new ScrollView();
  controller.attach(el as unknown as HTMLElement);
  assert.ok(rafQueue.length > 0, "钉底应仍在进行");
  el.grow(800);
  el.emit("scroll");
  assert.equal(controller.state.stuck, true, "不应被自身滚动打断");
  flushFrames(40);
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight, "钉底应完成贴底");
  controller.detach();
});

test("跟随锁开启时外部离开底部，内容变化仍按锁拉回而不是改锁", () => {
  const { el, controller } = makeController(1000, 400);
  el.scrollTop = 0;
  el.grow(100);
  notifyContentChange();
  flushFrames(40);
  assert.equal(controller.state.stuck, true, "内容变化不得释放锁");
  assert.equal(controller.state.showScrollButton, false);
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight, "锁开时应送到新底部");
  controller.detach();
});

test("向下滚进入底部阈值即恢复跟随", () => {
  const { el, controller } = makeController(1000, 400);
  wheel(el, -300);
  el.scrollTop = 200;
  assert.equal(controller.state.stuck, false);

  el.scrollTop = 500;
  wheel(el, 60);
  flushFrames(40);
  assert.equal(controller.state.stuck, true);
  assert.equal(el.scrollTop, 600);
  controller.detach();
});

test("滚动条拖到底部附近（非像素级精确）即恢复跟随", () => {
  const { el, controller } = makeController(1000, 400);
  // clientX 落在滚动条区域（right 100 - (offsetWidth 115 - clientWidth 100) = 85）
  el.emit("mousedown", { clientX: 99, target: el });
  assert.equal(controller.state.stuck, false);
  // 拖到距底 20px：阈值内但非精确 0——旧实现要求 ≤1px，会保持释放态
  el.scrollTop = 580;
  emitWindow("mouseup");
  flushFrames(40);
  assert.equal(controller.state.stuck, true);
  assert.equal(controller.state.showScrollButton, false);
  assert.equal(el.scrollTop, 600);
  controller.detach();
});

test("嵌套滚动容器仍有余量时，上滚不释放外层跟随", () => {
  const { el, controller } = makeController(1000, 400);
  const nested = new FakeElement(500, 200);
  nested.style.overflowY = "auto";
  nested.scrollTop = 100;
  nested.parentElement = el;

  wheel(el, -50, nested);
  assert.equal(controller.state.stuck, true, "内层可消费的滚动不应释放外层");

  // 内层已到顶：滚动穿透到外层，应释放
  nested.scrollTop = 0;
  wheel(el, -50, nested);
  assert.equal(controller.state.stuck, false);
  controller.detach();
});

test("释放跟随后内容增高不移动视口", () => {
  const { el, controller } = makeController(1000, 400);
  wheel(el, -200);
  el.scrollTop = 150;
  el.grow(500);
  notifyContentChange();
  flushFrames(5);
  assert.equal(el.scrollTop, 150);
  assert.equal(controller.state.stuck, false);
  controller.detach();
});

test("跟随锁开启时高度缩短仍保持锁并贴到新底部", () => {
  const { el, controller } = makeController(1000, 400);
  assert.equal(el.scrollTop, 600);
  el.scrollHeight -= 300;
  el.scrollTop = Math.min(el.scrollTop, el.scrollHeight - el.clientHeight);
  notifyContentChange();
  flushFrames(40);
  assert.equal(controller.state.stuck, true, "缩短不得改锁");
  assert.equal(controller.state.showScrollButton, false);
  assert.equal(el.scrollTop, 300, "锁开时应贴到新底部");
  controller.detach();
});

test("跟随锁关闭时高度缩短不写 scrollTop 也不开锁", () => {
  const { el, controller } = makeController(1000, 400);
  wheel(el, -200);
  el.scrollTop = 150;
  el.scrollHeight -= 300;
  notifyContentChange();
  flushFrames(5);
  assert.equal(el.scrollTop, 150, "锁关时缩短不得移动视口");
  assert.equal(controller.state.stuck, false);
  controller.detach();
});

// ================================================================
// 骨架回调：onStickChange / onReachTop / markHeight-restoreHeight
// ================================================================

/** 带回调录制的实例（回调用例专用）。 */
function makeCallbackView(scrollHeight: number, clientHeight: number) {
  observerCallbacks.length = 0;
  const el = new FakeElement(scrollHeight, clientHeight);
  const stick: boolean[] = [];
  let reachTop = 0;
  const view = new ScrollView({
    onStickChange: (stuck) => stick.push(stuck),
    onReachTop: () => { reachTop += 1; },
  });
  view.attach(el as unknown as HTMLElement);
  flushFrames();
  return { el, view, stick, reachTop: () => reachTop };
}

test("回调：贴底时增高自动跟随（骨架接管的默认行为）", () => {
  const { el, view } = makeCallbackView(1000, 400);
  assert.equal(el.scrollTop, 600, "首屏立即贴底");
  assert.equal(view.state.stuck, true);

  el.grow(200);
  notifyContentChange();
  flushFrames();
  assert.equal(el.scrollTop, 800, "跟随态下内容增高滚到新底部");
});

test("回调：用户上滚触发 onStickChange(false)（置底按钮的开关来源）", () => {
  const { el, view, stick } = makeCallbackView(1000, 400);
  wheel(el, -120);
  flushFrames();
  assert.equal(view.state.stuck, false);
  assert.equal(view.state.showScrollButton, true);
  assert.deepEqual(stick.at(-1), false);
});

test("回调：滚回底部阈值内触发 onStickChange(true)", () => {
  const { el, view, stick } = makeCallbackView(1000, 400);
  wheel(el, -120);
  flushFrames();
  el.scrollTop = 590;      // 距底 10px，在默认 80px 阈值内
  wheel(el, 120);          // 向下滚，预测会到底 → 恢复跟随
  flushFrames();
  assert.equal(view.state.stuck, true);
  assert.deepEqual(stick, [false, true]);
});

test("回调：到顶通知一次，离开顶部区后再次到顶才再通知", () => {
  const { el, reachTop } = makeCallbackView(2000, 400);
  // 用户上滚 → 释放跟随（循环停），否则常驻循环会把视口按意图拉回底部。
  wheel(el, -120);
  flushFrames();
  el.scrollTop = 0;
  el.emit("scroll");
  flushFrames();
  assert.equal(reachTop(), 1, "首次到顶通知一次");

  el.emit("scroll");
  flushFrames();
  assert.equal(reachTop(), 1, "仍在顶部不重复通知");

  el.scrollTop = 600;      // 离开顶部区 → 重新武装
  el.emit("scroll");
  flushFrames();
  el.scrollTop = 0;
  el.emit("scroll");
  flushFrames();
  assert.equal(reachTop(), 2, "回到顶部后可以再次通知");
});

test("回调：前置插入不跳视口（markHeight / restoreHeight 按高度差补偿）", () => {
  const { el, view } = makeCallbackView(1000, 400);
  wheel(el, -120);         // 先松开跟随，模拟用户在读历史
  flushFrames();
  el.scrollTop = 300;

  const before = view.markHeight();
  el.grow(500);            // 往前面插了一页
  view.restoreHeight(before);
  assert.equal(el.scrollTop, 800, "视口按插入高度下移，内容位置不变");
});
