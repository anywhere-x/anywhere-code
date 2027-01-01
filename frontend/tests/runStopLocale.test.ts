import assert from "node:assert/strict";
import test from "node:test";
import { TimelineReplay } from "./fixtures/timelineReplay";
import { localePreference, setLocale } from "../src/composables/useLocale";
import { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { runFootView, runStopNote } from "../src/view/panelViews";
import { chatViewPolicy } from "../src/view/timelinePolicy";

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

test("切换语言后重投影更新真实 store 的 run 版本并通知 Footer 重绘", async () => {
  const previousLocale = localePreference.value;
  const original = "Stopped by the user. {@:untouched}";
  const store = new ConversationStore("run-stop-locale");
  const sync = new TimelineReplay(store, chatViewPolicy);
  const changes: Array<{ updates?: string[] }> = [];
  const unsubscribe = store.subscribe((_, change) => changes.push(change));

  try {
    setLocale("zh-CN");
    sync.commit({ timeline: [{
      entry_key: "run:r", kind: "run", seq: 1, idx: 0, last_seq: 1,
      rev: 1, run_id: "r", step: 1,
      payload: {
        outcome: "interrupted",
        stop_reason: { kind: "user_stopped", text: original },
      },
    }] }, { kind: "summary" });
    await flush();
    changes.length = 0;

    const chinese = store.state.nodes.find((node) => node.kind === "run");
    assert.ok(chinese);
    assert.equal(runStopNote(runFootView(chinese as never)), "已被用户停止");

    setLocale("en");
    sync.reproject();
    await flush();

    const english = store.state.nodes.find((node) => node.kind === "run");
    assert.ok(english);
    assert.notEqual(english, chinese);
    assert.equal(english.rev, chinese.rev + 1);
    assert.equal(changes.length, 1);
    assert.ok(changes[0].updates?.includes(chinese.key));
    assert.equal(runStopNote(runFootView(english as never)), "Stopped by the user");
    assert.equal((english.stopReason as { text: string }).text, original);

    sync.reproject();
    await flush();
    assert.equal(store.state.nodes.find((node) => node.kind === "run"), english);
    assert.equal(changes.length, 1);

    setLocale("zh-CN");
    sync.reproject();
    await flush();

    const restored = store.state.nodes.find((node) => node.kind === "run");
    assert.ok(restored);
    assert.equal(restored.rev, english.rev + 1);
    assert.equal(changes.length, 2);
    assert.ok(changes[1].updates?.includes(chinese.key));
    assert.equal(runStopNote(runFootView(restored as never)), "已被用户停止");
    assert.equal((restored.stopReason as { text: string }).text, original);
  } finally {
    unsubscribe();
    setLocale(previousLocale);
  }
});
