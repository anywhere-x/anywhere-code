import assert from "node:assert/strict";
import test from "node:test";
import { ScrollView } from "@anywhere-x/conversation-skeleton";

class NavigationViewport {
  scrollTop = 0;
  scrollHeight = 12000;
  clientHeight = 400;
  clientWidth = 100;
  offsetWidth = 115;
  clientTop = 2;
  style = { overflowY: "auto" };
  parentElement = null;
  clock = 0;
  reducedMotion = false;
  nextFrame = 0;
  frames = new Map<number, FrameRequestCallback>();
  listeners = new Map<string, Set<(event: any) => void>>();
  ownerDocument = { defaultView: {
    requestAnimationFrame: (fn: FrameRequestCallback) => { this.frames.set(++this.nextFrame, fn); return this.nextFrame; },
    cancelAnimationFrame: (id: number) => { this.frames.delete(id); },
    performance: { now: () => this.clock },
    matchMedia: () => ({ matches: this.reducedMotion }),
    getComputedStyle: (target: { style?: Record<string, string> }) => target.style ?? {},
    addEventListener: (name: string, fn: (event: any) => void) => this.addEventListener(`window:${name}`, fn),
    removeEventListener: (name: string, fn: (event: any) => void) => this.removeEventListener(`window:${name}`, fn),
  } };
  addEventListener(name: string, fn: (event: any) => void): void {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name)!.add(fn);
  }
  removeEventListener(name: string, fn: (event: any) => void): void { this.listeners.get(name)?.delete(fn); }
  emit(name: string, event: Record<string, unknown> = {}): void {
    for (const listener of this.listeners.get(name) ?? []) listener({ target: this, ...event });
  }
  getBoundingClientRect() { return { top: 20, right: 100, height: this.clientHeight }; }
  advance(ms: number): void {
    this.clock += ms;
    const batch = [...this.frames];
    this.frames.clear();
    for (const [, callback] of batch) callback(this.clock);
  }
}

function setup(reducedMotion = false) {
  const viewport = new NavigationViewport();
  viewport.reducedMotion = reducedMotion;
  const controller = new ScrollView();
  controller.attach(viewport as unknown as HTMLElement);
  return { viewport, controller };
}

// Wheel routing uses browser element identity; preserve other suites' global doubles.
function withElements(run: () => void): void {
  const scope = globalThis as unknown as Record<string, unknown>;
  const previous = { Element: scope.Element, HTMLElement: scope.HTMLElement };
  scope.Element = NavigationViewport;
  scope.HTMLElement = NavigationViewport;
  try { run(); } finally { Object.assign(scope, previous); }
}

test("定位远近距离都在固定300ms完成，半程位移按距离同比例变化", () => {
  for (const distance of [200, 10000]) {
    const { viewport, controller } = setup();
    controller.scrollToPosition(0);
    controller.scrollToPosition(distance, "smooth");
    assert.equal(viewport.scrollTop, 0);
    assert.equal(controller.state.stuck, false);
    viewport.advance(150);
    assert.equal(viewport.scrollTop, distance / 2);
    viewport.advance(149);
    assert.ok(viewport.scrollTop < distance, "299ms尚未抵达");
    viewport.advance(1);
    assert.equal(viewport.scrollTop, distance);
    assert.equal(viewport.frames.size, 0, "300ms后不继续排帧");
    viewport.scrollHeight += 1000;
    viewport.emit("scroll");
    viewport.advance(100);
    assert.equal(viewport.scrollTop, distance, "后续流式增长不拉回底部");
    assert.equal(controller.state.stuck, false);
    controller.dispose();
  }
});

test("新目标取消旧定位并从当前位置重新计时300ms", () => {
  const { viewport, controller } = setup();
  controller.scrollToPosition(0);
  controller.scrollToPosition(10000, "smooth");
  viewport.advance(150);
  assert.equal(viewport.scrollTop, 5000);
  controller.scrollToPosition(1000, "smooth");
  viewport.advance(150);
  assert.equal(viewport.scrollTop, 3000);
  viewport.advance(150);
  assert.equal(viewport.scrollTop, 1000);
  assert.equal(viewport.frames.size, 0);
  controller.dispose();
});

test("分页补偿平移进行中的定位路径，累积多次补偿且不重置300ms时钟", () => {
  const { viewport, controller } = setup();
  controller.scrollToPosition(10000);
  controller.scrollToPosition(0, "smooth");
  viewport.advance(150);
  assert.equal(viewport.scrollTop, 5000);
  let before = controller.markHeight();
  viewport.scrollHeight += 2000;
  controller.restoreHeight(before);
  assert.equal(viewport.scrollTop, 7000, "分页到达时即时补偿视口");
  viewport.advance(0);
  assert.equal(viewport.scrollTop, 7000, "下一帧不得覆盖已补偿的位置");
  viewport.advance(75);
  assert.equal(viewport.scrollTop, 2625, "225ms仍沿原缓动曲线，起点终点整体平移2000px");
  before = controller.markHeight();
  viewport.scrollHeight += 500;
  controller.restoreHeight(before);
  assert.equal(viewport.scrollTop, 3125);
  viewport.advance(74);
  assert.ok(viewport.scrollTop > 2500);
  viewport.advance(1);
  assert.equal(viewport.scrollTop, 2500, "原300ms截止时间落在累计平移后的同一run");
  assert.equal(viewport.frames.size, 0, "补偿不能延长动画");
  assert.equal(controller.state.stuck, false);
  controller.scrollToPosition(4500, "smooth");
  viewport.advance(300);
  assert.equal(viewport.scrollTop, 4500, "下次定位不继承已完成动画的补偿");
  controller.dispose();
});

test("滚轮、滚动条拖动、触摸和原生键盘立即中断定位", () => withElements(() => {
  const interrupts = [
    (v: NavigationViewport) => v.emit("wheel", { deltaY: -20, deltaMode: 0 }),
    (v: NavigationViewport) => v.emit("wheel", { deltaY: 20, deltaMode: 0 }),
    (v: NavigationViewport) => v.emit("mousedown", { clientX: 99 }),
    (v: NavigationViewport) => v.emit("touchstart", { touches: [{ clientY: 20 }] }),
    (v: NavigationViewport) => v.emit("keydown", { key: "PageUp" }),
    (v: NavigationViewport) => v.emit("keydown", { key: "PageDown" }),
  ];
  for (const interrupt of interrupts) {
    const { viewport, controller } = setup();
    controller.scrollToPosition(0);
    controller.scrollToPosition(10000, "smooth");
    viewport.advance(100);
    const interruptedAt = viewport.scrollTop;
    interrupt(viewport);
    viewport.advance(400);
    assert.equal(viewport.scrollTop, interruptedAt);
    assert.equal(controller.state.stuck, false);
    controller.dispose();
  }
}));

test("定位取消旧PageDown采样且preventDefault的导航键不会恢复跟随", () => {
  const { viewport, controller } = setup();
  // At the bottom, PageDown schedules a native-key reconciliation that would restore following.
  viewport.emit("keydown", { key: "PageDown" });
  controller.scrollToPosition(0, "smooth");
  viewport.emit("keydown", { key: "PageDown", defaultPrevented: true });
  viewport.advance(150);
  assert.equal(viewport.scrollTop, 5800);
  assert.equal(controller.state.stuck, false);
  viewport.advance(150);
  assert.equal(viewport.scrollTop, 0);
  assert.equal(controller.state.stuck, false);
  controller.dispose();
});

test("置底和卸载清理定位动画，减少动态效果时即时定位", () => {
  const { viewport, controller } = setup();
  controller.scrollToPosition(0);
  controller.scrollToPosition(5000, "smooth");
  viewport.advance(100);
  controller.scrollToBottom(true);
  viewport.advance(400);
  assert.equal(viewport.scrollTop, 11600);
  assert.equal(controller.state.stuck, true);
  controller.scrollToPosition(100, "smooth");
  viewport.advance(100);
  controller.dispose();
  const stopped = viewport.scrollTop;
  viewport.advance(400);
  assert.equal(viewport.scrollTop, stopped);
  assert.equal(viewport.frames.size, 0);
  const reduced = setup(true);
  reduced.controller.scrollToPosition(1234, "smooth");
  assert.equal(reduced.viewport.scrollTop, 1234);
  assert.equal(reduced.viewport.frames.size, 0);
  reduced.controller.dispose();
});

test("元素定位由滚动层计算边框、scroll-margin和视口内对齐，不滚动祖先", () => {
  const { viewport, controller } = setup();
  controller.scrollToPosition(500);
  const target = {
    style: { scrollMarginTop: "24px", scrollMarginBottom: "4px" },
    getBoundingClientRect: () => ({ top: 800, height: 100 }),
  } as unknown as HTMLElement;
  controller.scrollToElement(target, "start", "smooth");
  viewport.advance(300);
  assert.equal(viewport.scrollTop, 500 + 800 - 20 - 2 - 24);
  assert.equal(controller.state.stuck, false);
  controller.dispose();
});
