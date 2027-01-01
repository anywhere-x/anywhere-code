import assert from "node:assert/strict";
import test from "node:test";
import type { LiveDocument, TimelineItem } from "@anywhere-x/engine-sdk";
import { ConversationStore, deriveRows } from "@anywhere-x/conversation-skeleton";
import { TimelineReplay } from "./fixtures/timelineReplay";
import { setLocale, t } from "../src/composables/useLocale";
import { explorationCounts } from "../src/view/panelViews";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { toFileView } from "../src/view/contentAdapter";
import type { RunFileChangesItem } from "../src/view/runFileChanges";

/**
 * A patch that touches several files is presented as several independent tool calls, one per file.
 * Nothing new is built for it: the ordinary fold rules then apply on their own.
 */

const entry = (key: string, kind: string, payload: Record<string, unknown>, seq: number, rev = 1): TimelineItem =>
  ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, rev, run_id: "r", step: 2 }) as TimelineItem;
const run = (rev = 1) => entry("r", "run", { outcome: "completed", ended_at: 9 }, 1, rev);
/** The engine's live tool-call item: the patch is raw argument text, possibly still streaming. */
const liveDoc = (argumentsText: string, index = 0): LiveDocument => ({
  rev: index + 1,
  items: {
    "live:tool_call:call": {
      key: "live:tool_call:call", kind: "tool_call", call_id: "call", name: "apply_patch", title: "Apply Patch",
      index, run_id: "r", step: 2, arguments: argumentsText,
    },
  },
});

const patchText = (...paths: string[]) =>
  `*** Begin Patch\n${paths.map((path) => `*** Update File: ${path}\n@@\n-old\n+new`).join("\n")}\n*** End Patch`;
const receipt = (path: string) =>
  ({ path, change: "modified", outcome: "completed", added: 1, removed: 1, patch: "@@ -1 +1 @@\n-old\n+new", patch_truncated: false });

function setup() {
  const store = new ConversationStore("patch-entries");
  const sync = new TimelineReplay(store, chatViewPolicy);
  const rows = () => deriveRows(store.state.nodes).flatMap((row) => row.kind === "runBlock" ? row.rows : [row]);
  const workFolds = () => rows().filter((row) => row.kind === "fold" && row.cluster !== "subagent");
  const summary = () => workFolds().flatMap((fold) => fold.kind === "fold" ? explorationCounts(fold.items) : [])
    .map(({ count, label }) => t("chat.exploration.item", { count, label })).join(" · ");
  return { store, sync, rows, workFolds, summary };
}

test("一次补丁改两个文件，结束后和两次独立调用一样折进「工作过程」", () => {
  setLocale("zh-CN");
  const { sync, store, workFolds, summary } = setup();
  sync.commit({ timeline: [run(), entry("batch", "tool.ended", {
    call_id: "batch", name: "apply_patch", title: "Apply Patch", outcome: "completed", arguments: { input: patchText("a.rs", "b.rs") },
    file_changes: [receipt("/w/a.rs"), receipt("/w/b.rs")],
  }, 3)] }, { kind: "summary" });

  // Two files are two entries, so the ordinary "two in a row" rule folds them with no other tool around.
  assert.equal(workFolds().length, 1, "the patch's files must form one work fold");
  const [fold] = workFolds();
  assert.ok(fold?.kind === "fold");
  assert.equal(fold.items.length, 2);
  assert.deepEqual(fold.items.map((item) => toFileView(item).fileName), ["a.rs", "b.rs"], "each entry draws exactly its own file");
  assert.equal(summary(), "文件编辑 × 2");
  assert.equal(new Set(store.state.nodes.filter((node) => node.kind === "toolCall").map((node) => node.key)).size, 2,
    "each file keeps its own stable identity");
});

test("流式输出时文件行逐个出现，已出现的行不换身份", () => {
  setLocale("zh-CN");
  const { sync, store } = setup();
  sync.commit({ timeline: [entry("r", "run", { started_at: 1 }, 1)] }, { kind: "summary" });
  sync.preview(liveDoc(patchText("a.rs")));
  const firstKeys = store.state.nodes.filter((node) => node.kind === "toolCall").map((node) => node.key);
  assert.equal(firstKeys.length, 1);

  // The model goes on to name a second file in the same patch: one more row, the first one untouched.
  sync.preview(liveDoc(patchText("a.rs", "b.rs"), 1));
  const toolNodes = store.state.nodes.filter((node) => node.kind === "toolCall");
  assert.deepEqual(toolNodes.map((node) => node.key).slice(0, 1), firstKeys, "the first row keeps its identity");
  assert.equal(toolNodes.length, 2);
  assert.deepEqual(toolNodes.map((node) => toFileView(node).fileName), ["a.rs", "b.rs"]);
  assert.ok(toolNodes.every((node) => node.terminal === false), "a streaming patch stays in progress");
});

test("运行结束后的「已修改 N 个文件」按文件计一次，不因拆分而重复", () => {
  setLocale("zh-CN");
  const { sync, store } = setup();
  sync.commit({ timeline: [run(), entry("batch", "tool.ended", {
    call_id: "batch", name: "apply_patch", title: "Apply Patch", outcome: "completed", arguments: { input: patchText("a.rs", "b.rs") },
    file_changes: [receipt("/w/a.rs"), receipt("/w/b.rs")],
  }, 3), entry("again", "tool.ended", {
    call_id: "again", name: "apply_patch", title: "Apply Patch", outcome: "completed", arguments: { input: patchText("a.rs") },
    file_change: { ...receipt("/w/a.rs"), change: undefined },
  }, 4)] }, { kind: "summary" });

  const cards = store.state.nodes.filter((node) => node.kind === "runFileChanges") as RunFileChangesItem[];
  assert.equal(cards.length, 1);
  const files = cards[0].files.map((file) => [file.path, file.added, file.removed, file.edits.length]).sort();
  assert.deepEqual(files, [["/w/a.rs", 2, 2, 2], ["/w/b.rs", 1, 1, 1]], "three edits over two files, each counted once");
});
