import assert from "node:assert/strict";
import test from "node:test";
import { inheritedSubagentFor } from "../src/components/chat/inheritedSubagentContext";
import { projectAgent } from "../src/services/timeline/projection";
import { computed } from "vue";
import { setLocale } from "../src/composables/useLocale";
import { subagentDefinitionDisplay } from "../src/utils/subagentDisplay";

const reference = { sourceSessionId: "engine-source-A", agentId: "A-child", name: "researcher", taskTitle: "Original task" };
test("inherited display uses localized builtin provenance and exact cached definitions without changing identity", () => {
  const label = computed(() => subagentDefinitionDisplay("explore").label);
  try {
    setLocale("zh-CN");
    assert.equal(label.value, "探索者");
    assert.equal(subagentDefinitionDisplay("generalPurpose").label, "执行者");
    assert.equal(subagentDefinitionDisplay("code-reviewer").label, "审查者");
    setLocale("en");
    assert.equal(label.value, "Explorer");
    assert.equal(subagentDefinitionDisplay("generalPurpose").label, "Executor");
    assert.equal(subagentDefinitionDisplay("code-reviewer").label, "Reviewer");
    const catalog = [{ state_key: "product/reader", name: "reader", label: "自建阅读者", source: "local", enabled: false }];
    assert.equal(subagentDefinitionDisplay("product/reader", catalog).label, "自建阅读者");
    assert.equal(subagentDefinitionDisplay("reader", catalog).label, "自建阅读者");
    assert.equal(subagentDefinitionDisplay("自建阅读者", catalog).label, "自建阅读者", "labels cannot act as lookup identities");
    assert.equal(subagentDefinitionDisplay("explore", [{ name: "explore", label: "My custom explorer", source: "local" }]).label, "My custom explorer");
    assert.equal(subagentDefinitionDisplay("reader", [{ name: "reader", label: " " }]).label, "reader");
    assert.equal(subagentDefinitionDisplay("unknown").label, "unknown");
  } finally { setLocale("zh-CN"); }
});
test("Worker follows the UI language and a retired definition can use its recorded label", () => {
  const catalog = [{ name: "worker", state_key: "builtin/worker", source: "builtin", label: "Worker" }];
  const label = computed(() => subagentDefinitionDisplay("worker", catalog).label);
  try {
    setLocale("zh-CN");
    assert.equal(label.value, "执行者");
    assert.equal(subagentDefinitionDisplay("worker", [], "Worker").label, "Worker");
    assert.equal(subagentDefinitionDisplay("reviewer", catalog, "Reviewer").label, "Reviewer");
    assert.equal(subagentDefinitionDisplay("worker", [
      { name: "worker", state_key: "product/worker", source: "local", label: "My Worker" },
    ]).label, "My Worker");
    setLocale("en");
    assert.equal(label.value, "Worker");
  } finally { setLocale("zh-CN"); }
});
test("inherited refs use only persisted identity and current children always win", () => {
  assert.equal(inheritedSubagentFor("A-child", [reference], []), reference);
  assert.equal(inheritedSubagentFor("new-child", [reference], []), null);
  assert.equal(inheritedSubagentFor("", [reference], []), null);
  assert.equal(inheritedSubagentFor("A-child", [reference], [{ agentId: "A-child", name: "current" }]), null);
  assert.equal(inheritedSubagentFor("A-child", [reference, { ...reference, sourceSessionId: "ambiguous-source" }], []), null);
});
test("AgentSnapshot projects refs independently, missing fields restore as [] and no execution state is invented", () => {
  const base = { rev: 1, status: "idle", run_id: null, last_title: null, last_outcome: null };
  assert.deepEqual(projectAgent(base as never)?.inheritedSubagents, []);
  const raw = { source_session_id: reference.sourceSessionId, agent_id: reference.agentId, name: reference.name, task_title: reference.taskTitle };
  const snapshot = { ...base, inherited_subagents: [raw] };
  assert.deepEqual(projectAgent(snapshot as never)?.inheritedSubagents, [reference]);
  assert.deepEqual(snapshot.inherited_subagents, [raw]);
  assert.deepEqual(Object.keys(projectAgent(snapshot as never)!.inheritedSubagents[0]).sort(), ["agentId", "name", "sourceSessionId", "taskTitle"]);
  assert.deepEqual(projectAgent({ ...base, inherited_subagents: [{ agent_id: "orphan" }] } as never)?.inheritedSubagents, []);
});
