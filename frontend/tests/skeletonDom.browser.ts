import { ConversationStore, ConversationView, FoldPanel, type TimelineNode, type TimelineRun } from "@anywhere-x/conversation-skeleton";
import { RenderList, RunBlockView } from "@anywhere-x/conversation-skeleton";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 280));
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!condition()) {
    check(performance.now() < deadline, "timed out waiting for animation lifecycle");
    await frame();
  }
}
const item = (key: string, extra = {}): TimelineNode => ({ key, rev: 1, kind: "custom-card", ...extra });
const run = (terminal: boolean, rev = 1): TimelineRun => ({ key: "r", kind: "run", runId: "r", terminal, rev });

export async function runTests(): Promise<Array<{ name: string; error?: string }>> {
  const results: Array<{ name: string; error?: string }> = [];
  async function scenario(name: string, action: () => void | Promise<void>) {
    try { await action(); results.push({ name }); }
    catch (error) { results.push({ name, error: String(error) }); }
    finally { document.body.replaceChildren(); }
  }

  await scenario("only fold pins default to 250px while ordinary pins and active group tails stay unchanged", async () => {
    const store = new ConversationStore("pin-defaults");
    const view = new ConversationView({ store, host: {
      renderItem(entry, host) { host.textContent = entry.key; },
      renderFoldHead(_context, host) { host.textContent = "Tools"; },
    } });
    const unmount = view.mount(document.body);
    try {
      store.reconcile([
        item("ordinary"), run(false),
        item("done-a", { runKey: "r", cluster: "process", terminal: true }),
        item("done-b", { runKey: "r", cluster: "process", terminal: true }),
        item("active", { runKey: "r", cluster: "process", terminal: false }),
      ], { presentation: "restore" });
      await flush();
      const ordinary = view.root.querySelector<HTMLElement>('[data-hv="entry-row"][data-hv-key="ordinary"]')!;
      const fold = view.root.querySelector<HTMLElement>('[data-hv="fold"]')!;
      const active = view.root.querySelector<HTMLElement>('[data-hv="entry-row"][data-hv-key="active"]')!;
      const ordinaryPin = ordinary.querySelector<HTMLElement>('[data-hv="pin"]')!;
      const foldPin = fold.querySelector<HTMLElement>('[data-hv="pin"]')!;
      check(ordinaryPin.getBoundingClientRect().height === 180, "ordinary entry reserve must retain its 180px skeleton fallback");
      check(foldPin.getBoundingClientRect().height === 250, "collapsed group reserve must default to 250px");
      check(!active.querySelector('[data-hv="pin"]'), "active content outside a collapsed group must carry no independent pin");
    } finally { unmount(); }
  });

  await scenario("cross-list message migration never retains a second scroll reserve", async () => {
    for (const following of [true, false]) {
      const scroller = document.createElement("div");
      scroller.className = "skeleton-timeline";
      scroller.style.cssText = "height:700px;width:800px;--user-msg-pin-h:455px;--hv-pin-h:150px";
      document.body.append(scroller);
      const store = new ConversationStore(`message-migration-${following}`);
      const view = new ConversationView({ store, scroll: {}, host: {
        pinHeight: "150px", entryMotion: { enterMs: 260, exitMs: 160, exitDwellMs: 200 },
        renderItem(entry, host) {
          const content = document.createElement("div");
          content.style.height = `${entry.height ?? 40}px`;
          content.textContent = entry.key;
          if (entry.kind === "userMessage") {
            content.style.position = "relative";
            const pin = document.createElement("div");
            pin.dataset.hv = "pin";
            pin.dataset.owner = "user";
            pin.setAttribute("aria-hidden", "true");
            pin.style.cssText = "position:absolute;top:0;left:0;right:0;height:var(--user-msg-pin-h);pointer-events:none";
            content.append(pin);
          }
          host.append(content);
        },
        renderRun(_run, host) { host.textContent = "Working"; },
      } });
      const unmount = view.mount(scroller);
      try {
        const history = item("history", { height: 700 });
        const trigger = item("trigger", { kind: "userMessage" });
        const tool = item("tool", { runKey: "r", seq: 2, height: 60 });
        const pending = item("message", { kind: "userMessage", unread: true });
        const prefix = [history, trigger, run(false), tool];
        store.reconcile([...prefix, pending], { presentation: "restore" }); await flush();
        await pause();
        if (!following) { view.beginUserScroll(); scroller.scrollTop = 100; }
        const manualTop = scroller.scrollTop;
        const consumed = { ...pending, unread: undefined, runKey: "r", seq: 3, rev: 2 };
        store.reconcile([...prefix, consumed]); await flush();
        const samples: Array<{ height: number; top: number }> = [];
        const sample = async (duration: number) => {
          const start = performance.now();
          do {
            await frame();
            samples.push({ height: scroller.scrollHeight, top: scroller.scrollTop });
          } while (performance.now() - start < duration);
        };
        await sample(60);
        store.reconcile([...prefix, consumed, item("thinking", { runKey: "r" })]); await flush();
        await sample(500);
        const heights = samples.map((sample) => sample.height);
        check(Math.max(...heights) - Math.min(...heights) <= 2,
          `migration and following content must not inflate then shrink scroll range: ${Math.min(...heights)}..${Math.max(...heights)}`);
        if (!following) check(samples.every((sample) => Math.abs(sample.top - manualTop) <= 1), "migration must preserve a manual reader");
        // Repeated updates must not revive the retired source row or replay its exit.
        store.reconcile([...prefix, { ...consumed, rev: 3 }, item("thinking", { runKey: "r", rev: 2 })]); await flush();
        const before = scroller.scrollHeight;
        await sample(300);
        check(Math.abs(scroller.scrollHeight - before) <= 1, "later updates must retain the same scroll reserve");
      } finally { unmount(); scroller.remove(); }
    }
  });

  await scenario("restored batches and existing mounts stay still while live arrivals animate", async () => {
    const store = new ConversationStore("restore-motion");
    store.reconcile([item("mounted", { kind: "userMessage" })]);
    await flush();
    const view = new ConversationView({ store, host: {
      entryMotion: { enterMs: 260, exitMs: 260 },
      renderItem(entry, host) { host.textContent = entry.key; },
    } });
    const unmount = view.mount(document.body);
    try {
      const animationCount = (key: string) => view.root.querySelector<HTMLElement>(`[data-hv-key="${key}"]`)!.getAnimations({ subtree: true }).length;
      check(animationCount("mounted") === 0, "mounting existing content must not replay entrance");
      const history = [item("mounted", { kind: "userMessage" }), run(false), item("old-tool", { runKey: "r" })];
      store.reconcile(history, { presentation: "restore" }); await flush();
      check(animationCount("r") === 0, "history in a new run block must arrive without entrance");
      const detail = [...history, item("old-detail", { runKey: "r" })];
      store.reconcile(detail, { presentation: "restore" }); await flush();
      check(animationCount("old-detail") === 0, "later detail batches must remain static");
      store.reconcile([item("older"), ...detail], { presentation: "restore" }); await flush();
      check(animationCount("older") === 0 && animationCount("mounted") === 0, "paging must neither animate old rows nor slide their neighbors");
      const live = [...store.state.nodes, item("new-tool", { runKey: "r" })];
      store.reconcile(live);
      store.reconcile([item("late-history"), ...live], { presentation: "restore" });
      await flush();
      check(animationCount("new-tool") > 0 && animationCount("late-history") === 0, "mixed batches must preserve each new key's presentation intent");
      const user = item("new-user", { kind: "userMessage", text: "a long message" });
      store.reconcile([...store.state.nodes, user]); await flush();
      const row = view.root.querySelector<HTMLElement>('[data-hv-key="new-user"]')!;
      const visual = row.querySelector<HTMLElement>('[data-hv="motion"]')!;
      for (const animation of row.getAnimations({ subtree: true })) { animation.pause(); animation.currentTime = 0; }
      const displacement = new DOMMatrix(getComputedStyle(visual).transform).m42;
      check(displacement > 0 && displacement <= 6.1, `new user messages must have a small fixed displacement, got ${displacement}`);
      check(getComputedStyle(row).transform === "none", "entrance must leave the scroll geometry still");
    } finally { unmount(); }
  });

  await scenario("manually expanding restored groups and runs does not replay child entrances", async () => {
    const store = new ConversationStore("restored-expansion");
    const view = new ConversationView({ store, host: {
      entryMotion: { enterMs: 260 }, foldDurationMs: 0,
      renderItem(entry, host) { host.textContent = entry.key; },
    } });
    const unmount = view.mount(document.body);
    try {
      store.reconcile([run(true), ...["a", "b"].map((key) => item(key, { runKey: "r", cluster: "process", gate: 2, terminal: true }))], { presentation: "restore" });
      await flush();
      view.root.querySelector<HTMLElement>('[data-hv="run-block-head"]')!.click();
      view.root.querySelector<HTMLElement>('[data-hv="fold-head"]')!.click();
      const children = view.root.querySelector<HTMLElement>('[data-hv="fold-inner"]')!;
      check(children.getAnimations({ subtree: true }).length === 0, "manual history expansion must not animate each child into place");
    } finally { unmount(); }
  });

  await scenario("restore-only height updates and reorders never slide existing neighbors", async () => {
    const store = new ConversationStore("restore-updates");
    const view = new ConversationView({ store, host: {
      entryMotion: { enterMs: 260 },
      renderItem(entry, host) { host.style.height = `${entry.height ?? 30}px`; },
    } });
    const unmount = view.mount(document.body);
    try {
      store.reconcile([item("a"), item("b")], { presentation: "restore" }); await flush();
      store.reconcile([item("a", { height: 100 }), item("b")], { presentation: "restore" }); await flush();
      check(view.root.getAnimations({ subtree: true }).length === 0, "restoring existing height changes must not animate following rows");
      store.reconcile([item("b"), item("a", { height: 100 })], { presentation: "restore" }); await flush();
      check(view.root.getAnimations({ subtree: true }).length === 0, "restoring existing order must not replay movement");
    } finally { unmount(); }
  });

  await scenario("run uses structural terminal and releases footer across state changes", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const disposed = { start: 0, end: 0 };
    const block = new RunBlockView({ host: {
      renderItem() {},
      renderRun(_entry, host, part) {
        host.textContent = part;
        return () => { disposed[part]++; };
      },
    } }, run(false), root);
    try {
      block.update({ ...run(false), outcome: "completed", endedAt: 4 }, []);
      check(!root.querySelector('[data-hv="run-block-foot"]'), "business outcome must not end a running structure");
      block.update(run(true, 2), []);
      check(root.querySelector('[data-hv="run-block-foot"]'), "terminal must show footer without business outcome");
      block.update(run(true, 3), []);
      check(disposed.end === 1, "footer replacement must release previous renderer");
      block.update(run(false, 4), []);
      check(disposed.end === 2, "footer removal must release renderer");
      block.update(run(true, 5), []);
    } finally { block.dispose(); }
    check(disposed.end === 3, "block unmount must release current footer exactly once");
    check(disposed.start === 5, "each replaced head and final head must be released");
  });

  await scenario("all terminal runs default closed, including interrupted runs without a final answer", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const memory = new Map<string, boolean>();
    const block = new RunBlockView({
      host: { renderItem() {} },
      displayMemory: { get: (key) => memory.get(key), set: (key, value) => { memory.set(key, value); } },
    }, run(false), root);
    try {
      block.update(run(false), []);
      check(root.dataset.hvCollapsed === "false", "running run must remain expanded");
      block.update({ ...run(true, 2), outcome: "interrupted" }, []);
      check(root.dataset.hvCollapsed === "true", "interrupted run without pin must default closed");
      const head = root.querySelector<HTMLElement>('[data-hv="run-block-head"]')!;
      head.click();
      block.update(run(true, 3), []);
      check(root.dataset.hvCollapsed === "false", "manual expansion must survive subsequent updates");
      head.click();
      block.update(run(true, 4), []);
      check(root.dataset.hvCollapsed === "true", "manual collapse must survive subsequent updates");
      block.update(run(false, 5), []);
      check(root.dataset.hvCollapsed === "false", "active structure must expand even with collapsed memory");
    } finally { block.dispose(); }
  });

  await scenario("fold header renderer is released on replacement and disposal", () => {
    let disposed = 0;
    const fold = new FoldPanel({
      renderItem() {},
      renderFoldHead(_ctx, host) {
        host.textContent = "header";
        return () => { disposed++; };
      },
    }, "fold:a", { runKey: "r" });
    try {
      fold.update([item("a")]);
      fold.update([item("a", { rev: 2 })]);
      check(disposed === 1, "non-patchable header must release previous renderer");
    } finally { fold.dispose(); }
    check(disposed === 2, "current header must be disposed on unmount");
  });

  await scenario("patchable run and fold renderers preserve their mounted instance", () => {
    let created = 0;
    let destroyed = 0;
    const paint = (_entry: unknown, host: HTMLElement) => {
      if (!host.firstChild) { host.append(document.createElement("span")); created++; }
      return Object.assign(() => { destroyed++; host.replaceChildren(); }, { patchable: true });
    };
    const root = document.createElement("div");
    const block = new RunBlockView({ host: { renderItem() {}, renderRun: paint } }, run(true), root);
    const fold = new FoldPanel({ renderItem() {}, renderFoldHead: paint }, "f", { runKey: "r" });
    try {
      block.update(run(true), []);
      fold.update([item("a")]);
      const count = created;
      block.update(run(true, 2), []);
      fold.update([item("a", { rev: 2 })]);
      check(created === count && destroyed === 0, "patchable renderers must patch without destroying instances");
    } finally { block.dispose(); fold.dispose(); }
    check(destroyed === 3, "run head/footer and fold head must each release once");
  });

  await scenario("real list preserves row and component across fold migration and replaces", async () => {
    const store = new ConversationStore("one");
    const display = new Map<string, boolean>([["loose:fold:a", true]]);
    let mounts = 0;
    let disposes = 0;
    const view = new ConversationView({ store, host: {
      foldMemory: { get: (key) => display.get(key), set: (key, value) => { display.set(key, value); } },
      entryMotion: { enterMs: 0, exitMs: 0, exitDwellMs: 0 }, foldDurationMs: 0,
      renderItem(entry, host) {
        let button = host.querySelector("button");
        if (!button) { button = document.createElement("button"); host.append(button); mounts++; }
        button.textContent = String(entry.label ?? entry.key);
        return Object.assign(() => { disposes++; host.replaceChildren(); }, { patchable: true });
      },
    } });
    const unmount = view.mount(document.body);
    try {
      const a = item("a", { cluster: "custom", gate: 2, terminal: true });
      store.reconcile([a]); await flush();
      const button = view.root.querySelector("button");
      check(button, "initial row must mount");
      store.reconcile([a, item("b", { cluster: "custom", gate: 2, terminal: true })]); await flush();
      // Default group is closed; open synchronously before its teardown runs.
      view.root.querySelector<HTMLElement>('[data-hv="fold-head"]')?.click();
      await pause();
      check(view.root.contains(button), "moving into a fold must preserve component DOM");
      store.reconcile([item("formal", { replaces: ["a"], cluster: "custom", gate: 2, terminal: true, label: "settled" }), item("b", { cluster: "custom", gate: 2, terminal: true })]);
      await flush();
      view.root.querySelector<HTMLElement>('[data-hv="fold-head"][aria-expanded="false"]')?.click();
      await pause();
      check(view.root.contains(button) && button.textContent === "settled", `replaces must transfer and patch the same component (mounts=${mounts}, disposes=${disposes}, oldConnected=${button.isConnected}, text=${button.textContent})`);
      check(mounts === 2 && disposes === 0, "grouping and transfer must not remount displayed content");
    } finally { unmount(); }
    check(disposes === mounts, "whole view unmount must release all mounted content");
  });

  await scenario("standalone replaces preserves its component", async () => {
    const store = new ConversationStore("single");
    let mounts = 0;
    const view = new ConversationView({ store, host: { renderItem(entry, host) {
      if (!host.firstChild) { host.append(document.createElement("button")); mounts++; }
      host.firstChild!.textContent = entry.key;
      return Object.assign(() => host.replaceChildren(), { patchable: true });
    } } });
    const unmount = view.mount(document.body);
    try {
      store.reconcile([item("live")]); await flush();
      const button = view.root.querySelector("button");
      store.reconcile([item("persisted", { replaces: ["live"] })]); await flush();
      check(view.root.contains(button) && button?.textContent === "persisted" && mounts === 1, "standalone transfer must retain component");
    } finally { unmount(); }
  });

  await scenario("leaving an expanded fold and returning preserves the same component", async () => {
    const store = new ConversationStore("migration");
    let mounts = 0;
    let disposed = 0;
    const view = new ConversationView({ store, host: {
      foldDurationMs: 0,
      renderItem(entry, host) {
        if (!host.firstChild) { host.append(document.createElement("span")); mounts++; }
        host.firstChild!.textContent = entry.key;
        return Object.assign(() => { disposed++; host.replaceChildren(); }, { patchable: true });
      },
    } });
    const unmount = view.mount(document.body);
    try {
      const nodes = ["a", "b", "c"].map((key) => item(key, { cluster: "group", gate: 2, terminal: true }));
      store.reconcile(nodes); await flush();
      view.root.querySelector<HTMLElement>('[data-hv="fold-head"]')!.click();
      const original = Array.from(view.root.querySelectorAll("span")).find((span) => span.textContent === "c")!;
      check(original && mounts === 3, "expanded group must mount its three entries");
      store.reconcile([nodes[0], nodes[1], { ...nodes[2], terminal: false }]); await flush();
      check(view.root.contains(original) && mounts === 3 && disposed === 0, "moving out of a group must not destroy and rebuild a component");
      store.reconcile(nodes); await flush();
      check(view.root.contains(original) && mounts === 3 && disposed === 0, "moving back into group must retain component");
      store.reconcile([nodes[0], nodes[1]]); await flush();
      check(disposed === 1, "truly removed group content must still be released");
    } finally { unmount(); }
    check(disposed === mounts, "migration must leave no orphaned renderer");
  });

  await scenario("removed content releases its shared renderer after leaving", async () => {
    const store = new ConversationStore("removal");
    let disposed = 0;
    const view = new ConversationView({ store, host: {
      entryMotion: { exitMs: 1, exitDwellMs: 0 },
      renderItem(_entry, host) { host.textContent = "temporary"; return () => { disposed++; }; },
    } });
    const unmount = view.mount(document.body);
    try {
      store.reconcile([item("temporary")]); await flush();
      store.reconcile([]); await flush(); await pause();
      check(disposed === 1, "removed content must release its renderer without waiting for view unmount");
    } finally { unmount(); }
    check(disposed === 1, "view unmount must not dispose removed content twice");
  });

  await scenario("fast tool and thinking completion visibly fades and moves into a closed group", async () => {
    const store = new ConversationStore("fast-group");
    const view = new ConversationView({ store, host: {
      entryMotion: { enterMs: 1000, exitMs: 400, exitDwellMs: 0 },
      renderItem(entry, host) { host.textContent = String(entry.kind); },
    } });
    const unmount = view.mount(document.body);
    try {
      const nodes = ["toolCall", "thinking", "toolCall"].map((kind, index) => item(`${kind}-${index}`, { kind, cluster: "process", gate: 2, terminal: false }));
      store.reconcile(nodes); await flush(); await frame(); await frame();
      const rows = nodes.map((node) => view.root.querySelector<HTMLElement>(`[data-hv="entry-row"][data-hv-key="${node.key}"]`)!);
      const visuals = rows.map((row) => row.querySelector<HTMLElement>('[data-hv="motion"]')!);
      const entrances = rows.flatMap((row) => row.getAnimations({ subtree: true }));
      for (const animation of entrances) { animation.pause(); animation.currentTime = 500; }
      const before = rows.map((row, index) => ({
        opacity: Number(getComputedStyle(visuals[index]).opacity), height: row.offsetHeight,
        displacement: new DOMMatrix(getComputedStyle(visuals[index]).transform).m42,
      }));
      store.reconcile(nodes.map((node) => ({ ...node, terminal: true })));
      await until(() => rows.every((row) => row.dataset.hvState === "leaving"));
      // Explicitly paused CSS animations remain under WAAPI control after the CSS state changes.
      // Release our entrance controls after the exit has sampled them, before seeking its timeline.
      for (const animation of entrances) animation.cancel();
      rows.forEach((row, index) => {
        const animations = row.getAnimations({ subtree: true });
        for (const animation of animations) { animation.pause(); animation.currentTime = 0; }
        const startStyle = getComputedStyle(visuals[index]);
        check(Math.abs(new DOMMatrix(startStyle.transform).m42 - before[index].displacement) < 0.1, "exit must begin at the interrupted entrance position");
        check(Math.abs(Number(startStyle.opacity) - before[index].opacity) < 0.01, "exit must preserve the interrupted entrance opacity");
        for (const animation of animations) animation.currentTime = 200;
        const style = getComputedStyle(row);
        const visualStyle = getComputedStyle(visuals[index]);
        const opacity = Number(style.opacity) * Number(visualStyle.opacity);
        check(opacity > 0 && opacity < before[index].opacity, `${nodes[index].kind} must remain partially visible halfway through exit, got ${opacity}`);
        // Compare local displacement: adding the group header also changes the row's layout top.
        check(new DOMMatrix(visualStyle.transform).m42 < before[index].displacement, "exit content must move upward from the current entrance position");
        check(row.offsetHeight > 0 && row.offsetHeight < before[index].height, "exit must gradually reclaim actual row height");
        check(row.textContent === nodes[index].kind, "content must remain in the leaving row until exit finishes");
      });
      await until(() => rows.every((row) => !row.isConnected));
    } finally { unmount(); }
  });

  await scenario("grouping reclaims real height and following content moves once with the layout", async () => {
    const store = new ConversationStore("group-height");
    const view = new ConversationView({ store, host: {
      entryMotion: { enterMs: 260, exitMs: 400, exitDwellMs: 0 },
      renderItem(entry, host) { host.textContent = entry.key; },
    } });
    const unmount = view.mount(document.body);
    try {
      const nodes = ["a", "b"].map((key) => item(key, { cluster: "process", gate: 2, terminal: false }));
      const tail = item("tail", { pin: true });
      store.reconcile([...nodes, tail]); await flush(); await pause();
      const rows = nodes.map((node) => view.root.querySelector<HTMLElement>(`[data-hv="entry-row"][data-hv-key="${node.key}"]`)!);
      const follower = view.root.querySelector<HTMLElement>('[data-hv="entry-row"][data-hv-key="tail"]')!;
      store.reconcile([...nodes.map((node) => ({ ...node, terminal: true })), tail]);
      await until(() => rows.every((row) => row.dataset.hvState === "leaving"));
      const animations = rows.flatMap((row) => row.getAnimations({ subtree: true }));
      for (const animation of animations) { animation.pause(); animation.currentTime = 0; }
      const start = follower.getBoundingClientRect().top;
      const initialHeight = rows.reduce((height, row) => height + row.getBoundingClientRect().height, 0);
      for (const animation of animations) animation.currentTime = 200;
      const collapsedHeight = rows.reduce((height, row) => height + row.getBoundingClientRect().height, 0);
      const moved = start - follower.getBoundingClientRect().top;
      check(moved > 0 && Math.abs(moved - (initialHeight - collapsedHeight)) < 1, "following content must move by exactly the reclaimed height");
      check(follower.getAnimations().length === 0, "height collapse must not add a second movement to following content");
    } finally { unmount(); }
  });

  await scenario("exit clipping preserves the tail pin's scroll range while row height collapses", async () => {
    const store = new ConversationStore("exit-scroll-range");
    const viewport = document.createElement("div");
    viewport.style.cssText = "height:300px;overflow:auto;width:700px";
    document.body.append(viewport);
    const view = new ConversationView({ store, host: {
      pinHeight: "350px",
      entryMotion: { enterMs: 0, exitMs: 400, exitDwellMs: 0 },
      renderItem(entry, host) {
        const content = document.createElement("div");
        content.style.height = entry.key === "spacer" ? "1000px" : "30px";
        host.append(content);
      },
    } });
    const unmount = view.mount(viewport);
    try {
      const spacer = item("spacer");
      store.reconcile([spacer, item("tail")]); await flush(); await frame();
      const row = view.root.querySelector<HTMLElement>('[data-hv="entry-row"][data-hv-key="tail"]')!;
      viewport.scrollTop = viewport.scrollHeight;
      const before = { height: viewport.scrollHeight, top: viewport.scrollTop, row: row.offsetHeight };
      store.reconcile([spacer]);
      await until(() => row.dataset.hvState === "leaving");
      const reclaimed = before.row - row.offsetHeight;
      check(before.height - viewport.scrollHeight <= reclaimed + 8, "starting the exit must not discard the tail pin's scroll range");
      check(before.top - viewport.scrollTop <= reclaimed + 8, "starting the exit must not abruptly clamp the viewport position");
    } finally { unmount(); }
  });

  await scenario("stream updates during grouping cannot remove a row after its exit is cancelled", async () => {
    const store = new ConversationStore("cancel-group-exit");
    let mounts = 0;
    const view = new ConversationView({ store, host: {
      entryMotion: { enterMs: 150, exitMs: 120, exitDwellMs: 0 },
      renderItem(entry, host) {
        if (!host.firstChild) { host.append(document.createElement("span")); mounts++; }
        host.firstChild!.textContent = entry.key;
        return Object.assign(() => host.replaceChildren(), { patchable: true });
      },
    } });
    const unmount = view.mount(document.body);
    try {
      const nodes = ["a", "b", "c"].map((key) => item(key, { cluster: "process", gate: 2, terminal: key !== "c" }));
      store.reconcile(nodes); await flush(); await frame();
      const row = view.root.querySelector<HTMLElement>('[data-hv="entry-row"][data-hv-key="c"]')!;
      const originalHeight = row.offsetHeight;
      const grouped = nodes.map((node) => ({ ...node, terminal: true }));
      store.reconcile(grouped);
      await until(() => row.dataset.hvState === "leaving");
      // Subsequent stream commits must not create extra exit/finalize timers.
      for (let i = 0; i < 3; i++) {
        store.reconcile([...grouped, item("stream", { text: String(i) })]);
        await flush(); await frame();
      }
      store.reconcile(nodes); await flush();
      check(row.isConnected && row.textContent === "c", "returning row must retain its component");
      const mountsAfterReturn = mounts;
      await new Promise((resolve) => setTimeout(resolve, 200));
      check(row.isConnected && Number(getComputedStyle(row).opacity) === 1, "cancelled exit must leave the returned row visible after all prior exit deadlines");
      check(row.offsetHeight === originalHeight, "cancelled exit must restore the row's natural height");
      check(getComputedStyle(row.querySelector<HTMLElement>('[data-hv="motion"]')!).transform === "none", "cancelled exit must clear child movement");
      check(mounts === mountsAfterReturn, "cancelled exit must preserve component identity");
    } finally { unmount(); }
  });

  await scenario("persisted replacements keep live tools and thinking visible through grouping exit", async () => {
    for (const kind of ["toolCall", "thinking"]) {
      const store = new ConversationStore(`persisted-group-${kind}`);
      let mounts = 0;
      let disposed = 0;
      const view = new ConversationView({ store, host: {
        entryMotion: { enterMs: 150, exitMs: 120, exitDwellMs: 140 },
        renderItem(entry, host) {
          if (!host.firstChild) { host.append(document.createElement("span")); mounts++; }
          host.firstChild!.textContent = String(entry.label ?? entry.key);
          return Object.assign(() => { disposed++; host.replaceChildren(); }, { patchable: true });
        },
      } });
      const unmount = view.mount(document.body);
      try {
        const group = ["a", "b"].map((key) => item(key, { cluster: "process", gate: 2, terminal: true }));
        const live = item("live", { kind, cluster: "process", gate: 2, terminal: false, label: "running" });
        store.reconcile([run(false), ...group.map((node) => ({ ...node, runKey: "r" })), { ...live, runKey: "r" }]);
        await flush(); await pause();
        const row = view.root.querySelector<HTMLElement>('[data-hv="entry-row"][data-hv-key="live"]')!;
        const content = row.querySelector("span");
        store.reconcile([run(false), ...group.map((node) => ({ ...node, runKey: "r" })), {
          ...live, key: "persisted", replaces: ["live"], terminal: true, label: "completed", runKey: "r",
        }]);
        await flush();
        check(row.isConnected && row.contains(content), `${kind}: replacing a live key while grouping must retain its visible row for exit`);
        check(content?.textContent === "completed", `${kind}: exit must show the persisted terminal content`);
        await until(() => row.dataset.hvState === "leaving");
        await until(() => {
          const style = getComputedStyle(row);
          const visualStyle = getComputedStyle(row.querySelector<HTMLElement>('[data-hv="motion"]')!);
          const opacity = Number(style.opacity) * Number(visualStyle.opacity);
          return row.isConnected && opacity > 0 && opacity < 0.9
            && new DOMMatrix(visualStyle.transform).m42 < -1;
        });
        check(row.contains(content), `${kind}: visible content must move and fade with the leaving row`);
        await until(() => !row.isConnected);
        view.root.querySelector<HTMLElement>('[data-hv="fold-head"]')!.click();
        check(view.root.contains(content) && content?.textContent === "completed", `${kind}: expanding the group must recover the same component`);
        check(mounts === 3 && disposed === 0, `${kind}: exit and group migration must not remount or destroy the component`);
      } finally { unmount(); }
      check(disposed === mounts, `${kind}: unmount must release all components once`);
    }
  });

  await scenario("fold closing cannot destroy content that moved to a standalone row", async () => {
    const store = new ConversationStore("closing-migration");
    let mounts = 0;
    let disposed = 0;
    const view = new ConversationView({ store, host: {
      foldDurationMs: 20,
      renderItem(entry, host) {
        if (!host.firstChild) { host.append(document.createElement("span")); mounts++; }
        host.firstChild!.textContent = entry.key;
        return Object.assign(() => { disposed++; host.replaceChildren(); }, { patchable: true });
      },
    } });
    const unmount = view.mount(document.body);
    try {
      const nodes = ["a", "b", "c"].map((key) => item(key, { cluster: "group", gate: 2, terminal: true }));
      store.reconcile(nodes); await flush();
      const head = view.root.querySelector<HTMLElement>('[data-hv="fold-head"]')!;
      head.click();
      const original = Array.from(view.root.querySelectorAll("span")).find((span) => span.textContent === "c")!;
      head.click();
      store.reconcile([nodes[0], nodes[1], { ...nodes[2], terminal: false }]); await flush();
      await pause();
      check(view.root.contains(original) && original.textContent === "c", "closed group must not clear the migrated component");
      check(mounts === 3 && disposed === 2, "only the two still-hidden group entries should be disposed");
    } finally { unmount(); }
    check(disposed === 3, "migrated entry must remain owned and be released once at view unmount");
  });

  await scenario("terminal run teardown releases process content and expansion rebuilds it", async () => {
    const store = new ConversationStore("collapse");
    let mounts = 0;
    let disposed = 0;
    const view = new ConversationView({ store, host: {
      foldDurationMs: 0,
      entryMotion: { exitMs: 10 },
      renderItem(_entry, host) { mounts++; host.textContent = "process"; return () => { disposed++; }; },
    } });
    const unmount = view.mount(document.body);
    try {
      const process = item("process", { runKey: "r" });
      store.reconcile([run(false), process]); await flush();
      check(mounts === 1, "active process must mount");
      store.reconcile([run(true, 2), process]); await flush(); await pause();
      check(disposed === 1, "terminal collapse must release process renderer after transition");
      view.root.querySelector<HTMLElement>('[data-hv="run-block-head"]')!.click();
      check(mounts === 2, "manual expansion must rebuild collapsed process content");
    } finally { unmount(); }
    await pause();
    check(disposed === 2, "whole-view cleanup must not schedule duplicate renderer disposal");
  });

  await scenario("completed grouped runs release hidden renderers and timers across repeated rounds", async () => {
    const store = new ConversationStore("grouped-run-cleanup");
    const active = new Set<number>();
    const renderers = new WeakMap<HTMLElement, () => void>();
    let mounts = 0;
    let disposed = 0;
    const view = new ConversationView({ store, host: {
      foldDurationMs: 0,
      entryMotion: { exitMs: 1, exitDwellMs: 0 },
      renderItem(entry, host) {
        if (!renderers.has(host)) {
          mounts++;
          const timer = window.setInterval(() => {}, 10);
          active.add(timer);
          renderers.set(host, Object.assign(() => {
            disposed++; window.clearInterval(timer); active.delete(timer); renderers.delete(host); host.replaceChildren();
          }, { patchable: true }));
        }
        host.textContent = entry.key;
        return renderers.get(host)!;
      },
    } });
    const unmount = view.mount(document.body);
    const history: TimelineNode[] = [];
    try {
      for (let round = 0; round < 5; round++) {
        const current = { ...run(false), key: `run-${round}`, runId: `run-${round}` };
        const nodes = ["a", "b", "c"].map((key) => item(`${key}-${round}`, { runKey: current.runId, cluster: "process", gate: 2, terminal: false }));
        store.reconcile([...history, current, ...nodes]); await flush();
        store.reconcile([...history, current, ...nodes.map((node) => ({ ...node, terminal: true }))]); await flush();
        await until(() => !view.root.querySelector(`[data-hv="entry-row"][data-hv-key="a-${round}"]`));
        history.push({ ...current, rev: 2, terminal: true }, ...nodes.map((node) => ({ ...node, terminal: true })));
        store.reconcile(history); await flush();
        await until(() => disposed === mounts);
        check(active.size === 0, "collapsed terminal runs must not retain hidden renderer timers");
      }
      const head = view.root.querySelector<HTMLElement>('[data-hv="run-block"][data-hv-run="run-4"] > [data-hv="run-block-head"]')!;
      head.click();
      view.root.querySelector<HTMLElement>('[data-hv="run-block"][data-hv-run="run-4"] [data-hv="fold-head"]')!.click();
      check(active.size === 3, "manual expansion must rebuild released content from source data");
      head.click();
      await until(() => active.size === 0);
    } finally {
      unmount();
      for (const timer of active) window.clearInterval(timer);
    }
    check(disposed === mounts, "whole-view unmount must not release renderers twice");
  });

  await scenario("standalone terminal refresh releases the old renderer before repainting", async () => {
    for (const mode of ["replace", "patch", "patch-without-new-disposer"]) {
      const patchable = mode !== "replace";
      const parent = document.createElement("div"); document.body.append(parent);
      let latest = item("temporary", { terminal: false });
      let mounts = 0, disposed = 0;
      const active = new Set<number>();
      const renderers = new WeakMap<HTMLElement, () => void>();
      const list = new RenderList(parent, {
        exitBudget: { durationMs: 1, maxDwellMs: 0 },
        latestItem: () => latest,
        host: { renderItem(entry, host) {
          if (patchable && renderers.has(host)) {
            host.textContent = String(entry.terminal);
            return mode === "patch-without-new-disposer" ? undefined : renderers.get(host)!;
          }
          check(!host.firstChild, "non-patchable renderer must paint into a cleared host");
          mounts++;
          const timer = window.setInterval(() => {}, 10); active.add(timer);
          host.textContent = String(entry.terminal);
          const dispose = Object.assign(() => {
            disposed++; window.clearInterval(timer); active.delete(timer); renderers.delete(host); host.replaceChildren();
          }, { patchable });
          renderers.set(host, dispose);
          return dispose;
        } },
      });
      try {
        list.update([{ kind: "single", key: latest.key, item: latest }]);
        latest = { ...latest, rev: 2, terminal: true };
        list.update([]);
        await until(() => !parent.firstChild);
        check(disposed === mounts && active.size === 0, "all terminal refresh instances and timers must be released after exit");
        check(mounts === (patchable ? 1 : 2), "patchable renderers must preserve their mounted instance");
      } finally {
        list.dispose(); parent.remove();
        for (const timer of active) window.clearInterval(timer);
      }
    }
  });

  await scenario("removing a run releases its cached entries but preserves an entry moved to another run", async () => {
    const store = new ConversationStore("cached-run-migration");
    let mounts = 0, disposed = 0;
    const view = new ConversationView({ store, host: {
      foldDurationMs: 0,
      entryMotion: { exitMs: 1, exitDwellMs: 0 },
      renderItem(entry, host) {
        if (!host.firstChild) { mounts++; host.append(document.createElement("span")); }
        host.firstChild!.textContent = entry.key;
        return Object.assign(() => { disposed++; host.replaceChildren(); }, { patchable: true });
      },
    } });
    const unmount = view.mount(document.body);
    try {
      const nodes = ["a", "b", "c"].map((key) => item(key, { runKey: "r", cluster: "process", gate: 2, terminal: false }));
      store.reconcile([run(false), ...nodes]); await flush();
      const original = view.root.querySelector<HTMLElement>('[data-hv="entry"][data-hv-key="c"]')!.firstChild;
      store.reconcile([run(false), ...nodes.map((node) => ({ ...node, terminal: true }))]); await flush();
      await until(() => !view.root.querySelector('[data-hv="entry-row"][data-hv-key="c"]'));
      const next = { ...run(false), key: "other", runId: "other" };
      const migrated = [nodes[2], item("d"), item("e")].map((node) => ({ ...node, runKey: "other", cluster: "process", gate: 2, terminal: true }));
      store.reconcile([next, ...migrated]); await flush();
      await until(() => !view.root.querySelector('[data-hv="run-block"][data-hv-run="r"]'));
      check(disposed === 2, "old run removal must release its two cached renderers, preserving the migrated one");
      view.root.querySelector<HTMLElement>('[data-hv="fold-head"]')!.click();
      check(view.root.contains(original), "new run must recover the same migrated component");
      check(mounts === 5, "only the new entries should mount when the destination group opens");
    } finally { unmount(); }
    check(disposed === mounts, "all surviving and rebuilt renderers must release once on unmount");
  });

  await scenario("deleting content in a never-opened group releases detached pooled renderers", async () => {
    for (const keepGroup of [false, true]) {
      const store = new ConversationStore("closed-removal");
      let disposed = 0;
      const view = new ConversationView({ store, host: {
        entryMotion: { exitMs: 1, exitDwellMs: 0 },
        renderItem(_entry, host) { host.textContent = "pooled"; return () => { disposed++; }; },
      } });
      const unmount = view.mount(document.body);
      try {
        const nodes = ["a", "b", "c"].map((key) => item(key, { cluster: "group", gate: 2, terminal: true }));
        store.reconcile([nodes[0]]); await flush();
        store.reconcile(nodes); await flush(); await pause();
        check(disposed === 0, "joining a closed group must keep the existing pooled instance available");
        store.reconcile(keepGroup ? nodes.slice(1) : []); await flush(); await pause();
        check(disposed === 1, "globally removed, detached content must be released even if its group never opened");
      } finally { unmount(); }
      check(disposed === 1, "detached content must not be released twice");
    }
  });

  await scenario("two views keep stores and display state isolated", async () => {
    const stores = [new ConversationStore("main"), new ConversationStore("child")];
    const views = stores.map((store) => new ConversationView({ store, host: { renderItem(entry, host) { host.textContent = String(entry.label); } } }));
    const unmounts = views.map((view) => view.mount(document.body));
    try {
      stores[0].reconcile([item("shared-key", { label: "parent" })]);
      stores[1].reconcile([item("shared-key", { label: "child" })]); await flush();
      check(views[0].root.textContent === "parent" && views[1].root.textContent === "child", "same keys must remain instance-local");
      stores[0].reconcile([]); await flush(); await pause();
      check(views[1].root.textContent === "child", "clearing parent must not clear child");
    } finally { unmounts.forEach((unmount) => unmount()); }
  });
  return results;
}
