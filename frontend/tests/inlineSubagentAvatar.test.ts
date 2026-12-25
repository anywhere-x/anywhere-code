import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { renderToString } from "@vue/server-renderer";
import * as identity from "../src/components/chat/subagentDirectory";
import * as inheritedContext from "../src/components/chat/inheritedSubagentContext";
import * as subagentDisplay from "../src/utils/subagentDisplay";
import * as sendView from "../src/components/chat/toolCallView";
import { subagentsCache } from "../src/caches/resources";
import { useSubagentLabels } from "../src/components/chat/useSubagentLabels";
import * as inboxView from "../src/components/chat/inboxMessageView";
import { resourceFileLink } from "../src/utils/markdownLinks";
import { defaultAgentAvatar } from "../src/utils/agentAvatar";
import { locale as activeLocale, setLocale, t } from "../src/composables/useLocale";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
/** 升级前后端下发过的手选头像；解析必须忽略它，一律按名称哈希。 */
type CatalogEntry = NonNullable<Parameters<typeof identity.subagentInlineIdentity>[2]>[number] & { source?: string; avatar?: { shape: string; color: string } };
const catalog: Vue.Ref<CatalogEntry[]> = subagentsCache.items;
catalog.value = [
  { state_key: "definition:a", name: "researcher", label: "同名代理", avatar: { shape: "star", color: "blue" } },
  { state_key: "definition:b", name: "reviewer", label: "同名代理", avatar: { shape: "flower", color: "pink" } },
];
const directory = Vue.ref([
  { agentId: "child-a", name: "researcher", label: "同名代理" },
  { agentId: "child-b", name: "reviewer", label: "同名代理" },
]);
let sendCatalogRequests = 0;
const empty = Vue.defineComponent({ setup: () => () => null });
const avatar = Vue.defineComponent({
  props: ["avatar", "size", "animated", "identity"],
  setup: props => () => Vue.h("span", {
    "data-avatar": props.avatar.shape, "data-color": props.avatar.color,
    "data-size": props.size, "data-animated": String(props.animated),
    "data-identity": props.identity,
  }),
});
const icon = Vue.defineComponent({ props: ["name"], setup: props => () => Vue.h("i", { "data-icon": props.name }) });
function compile(path: string, modules: Record<string, unknown>): Vue.Component {
  const { descriptor } = parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const script = compileScript(descriptor, { id: path, inlineTemplate: true });
  const output = transformSync(script.content, { loader: "ts", format: "cjs" });
  const result = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", output.code)((name: string) => {
    if (name === "vue") return Vue;
    assert.ok(name in modules, `Unexpected module ${name}`);
    return modules[name];
  }, result, result.exports);
  return result.exports.default;
}
const inline = compile("../src/components/chat/InlineSubagentAvatar.vue", {
  "../common/AgentAvatar.vue": avatar,
  "../../caches/resources": { subagentsCache: { items: catalog, get: () => assert.fail("inline avatar must not fetch") } },
  "./subagentDirectory": identity,
  "./inheritedSubagentContext": inheritedContext,
  "../../utils/subagentDisplay": subagentDisplay,
});
const interactionHead = compile("../src/components/chat/SubagentInteractionHead.vue", {
  "./ChatIcon.vue": icon, "./InlineSubagentAvatar.vue": inline,
  "../../composables/useLocale": { t }, "./useSubagentLabels": { useSubagentLabels },
  "./toolcards/toolRow.css": {},
});
const send = compile("../src/components/chat/toolcards/cards/SendSubagentMessageCard.vue", {
  "../../EngineReminders.vue": empty, "../../ChatIcon.vue": icon,
  "../../InlineSubagentAvatar.vue": inline, "../../../../composables/useLocale": { t },
  "../../toolCallView": sendView, "../../subagentDirectory": identity,
  "../../inheritedSubagentContext": inheritedContext,
  "../../../../utils/subagentDisplay": subagentDisplay,
  "../../../../caches/resources": { subagentsCache: { items: catalog, get: async () => {
    sendCatalogRequests++;
    return catalog.value;
  } } },
  "../toolRow.css": {},
});
const inbox = compile("../src/components/chat/InboxMessageCard.vue", {
  "./ChatIcon.vue": icon, "./InlineSubagentAvatar.vue": inline,
  "./MarkdownRenderer.vue": empty, "./useSubagentLabels": { useSubagentLabels },
  "./inboxMessageView": inboxView,
  "./toolcards/toolRow.css": {}, // Browser stylesheet, with no effect on Node SSR.
});
const shell = compile("../src/components/chat/ShellCard.vue", {
  "./MarkdownRenderer.vue": empty, "../../utils/markdownLinks": { resourceFileLink },
  "./ChatIcon.vue": icon, "./EngineReminders.vue": empty, "./ToolHeaderTrailing.vue": empty,
  "./toolcards/WaitingHourglass.vue": empty,
  "./DeviceDirTag.vue": empty,
  "../../stores/app": { useAppStore: () => ({ availableDevices: [], currentDeviceId: "local" }) },
  "./toolCallView": sendView,
  "../../composables/useCopyFeedback": { useCopyFeedback: () => ({ copy: async () => true, isCopied: () => false }) },
});
const bash = compile("../src/components/chat/toolcards/cards/BashCard.vue", {
  "../../ShellCard.vue": shell,
});
async function render(component: Vue.Component, props: Record<string, unknown>, agents: identity.SubagentDirectoryRef = directory) {
  const app = Vue.createSSRApp(component, props);
  app.provide(identity.SUBAGENT_DIRECTORY_KEY, agents);
  app.config.globalProperties.$t = t;
  app.directive("scan", {});
  return renderToString(app);
}

test("inline identity: exact session id and definition name distinguish duplicate labels", () => {
  const reviewer = identity.subagentInlineIdentity("child-b", directory.value, catalog.value).avatar;
  const researcher = identity.subagentInlineIdentity("child-a", directory.value, catalog.value).avatar;
  assert.deepEqual(reviewer, defaultAgentAvatar("reviewer"), "按命中的定义名称取哈希，不用目录项上的手选值");
  assert.deepEqual(researcher, defaultAgentAvatar("researcher"));
  assert.notDeepEqual(reviewer, researcher, "同 label 的两个定义头像不同");
  assert.deepEqual(identity.subagentInlineIdentity("missing", directory.value, catalog.value), {
    label: "missing", avatar: defaultAgentAvatar("missing"),
  });
  assert.deepEqual(identity.subagentInlineIdentity("child-b", [{ agentId: "child-b", label: "同名代理" }], catalog.value).avatar, defaultAgentAvatar("child-b"));
  assert.deepEqual(identity.subagentInlineIdentity("child-b", [{ agentId: "child-b", name: "missing-definition", label: "researcher" }], catalog.value).avatar, defaultAgentAvatar("child-b"));
  assert.deepEqual(identity.subagentInlineIdentity("child-b", [{ agentId: "child-b", label: "unique" }], [
    { ...catalog.value[1], label: "unique" },
  ]).avatar, defaultAgentAvatar("reviewer"));
  assert.deepEqual(identity.subagentInlineIdentity("child-b", directory.value, catalog.value).avatar, reviewer, "目录项残留的 avatar 不参与解析");
});

test("collaboration head counts distinct agents by definition and omits single counts", async () => {
  const previousLocale = activeLocale.value;
  const previousCatalog = catalog.value;
  catalog.value = [...previousCatalog, { state_key: "builtin/worker", name: "worker", source: "builtin", label: "Worker", avatar: { shape: "star", color: "blue" } }];
  const agents = Vue.ref([
    { agentId: "worker-1", name: "worker", label: "Worker", lastTitle: "检查权限" },
    { agentId: "worker-2", name: "worker", label: "Worker", lastTitle: "补齐测试" },
    { agentId: "child-b", name: "reviewer", label: "审查者" },
  ]);
  const textOf = (html: string) => html.replace(/<[^>]*\bdata-avatar="[^"]+"[^>]*>/g, " [头像] ")
    .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  try {
    for (const [locale, expected] of [
      // One avatar per subagent of a group: two workers stack two, the single reviewer keeps one.
      ["zh-CN", /^协作过程 · 和 2 个 \[头像\]\s*\[头像\] 执行者\s*、\s*\[头像\] 审查者 进行了 5 次交互$/],
      ["en", /^Collaboration history · Interacted with 2 × \[头像\]\s*\[头像\] Worker\s*,\s*\[头像\] 审查者 5 times$/],
    ] as const) {
      setLocale(locale);
      const html = await render(interactionHead, {
        participants: [{ id: "worker-1" }, { id: "child-b" }, { id: "worker-2" }], interactionCount: 5, expanded: false,
      }, agents);
      assert.match(textOf(html), expected);
      assert.match(html, /data-icon="agent-interaction"/);
      assert.equal([...html.matchAll(/data-avatar=/g)].length, 3, "one avatar per subagent: worker-1, worker-2, child-b");
    }
    const empty = await render(interactionHead, { participants: [], interactionCount: 3, expanded: true });
    assert.doesNotMatch(empty, /data-avatar=/);
    assert.equal(textOf(empty), "Collaboration history · 3 agent interactions");
  } finally {
    catalog.value = previousCatalog;
    setLocale(previousLocale);
  }
});

test("collaboration head names the definition, not the first subagent's own name, when one definition dispatched several named subagents", async () => {
  // Five subagents from one definition, each with the name the model gave it. The head groups them
  // by definition ("5 个") and must say the definition's name; each subagent's own name belongs to
  // the rows underneath, once expanded.
  const previousLocale = activeLocale.value;
  const previousCatalog = catalog.value;
  catalog.value = [...previousCatalog, { state_key: "builtin/worker", name: "worker", source: "builtin", label: "Worker", avatar: { shape: "star", color: "blue" } }];
  const agents = Vue.ref([1, 2, 3, 4, 5].map(n => ({ agentId: `worker-${n}`, name: "worker", label: "Worker", ownName: `time-checker-${n}`, lastTitle: "查询当前日期时间" })));
  try {
    setLocale("zh-CN");
    const html = await render(interactionHead, {
      participants: agents.value.map(({ agentId }) => ({ id: agentId })), interactionCount: 10, expanded: false,
    }, agents);
    const text = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    assert.match(text, /和 5 个 执行者 进行了 10 次交互/, text);
    assert.doesNotMatch(text, /time-checker/, "the head names the definition; own names show in the expanded rows");
    assert.equal([...html.matchAll(/data-avatar=/g)].length, 5, "one avatar per subagent of the group, stacked");
    assert.equal([...html.matchAll(/class="[^"]*interaction-avatar-stack[^"]*is-stacked/g)].length, 1, "the group's avatars overlap");
  } finally {
    catalog.value = previousCatalog;
    setLocale(previousLocale);
  }
});

test("collaboration head uses recorded definition names before the session directory arrives", async () => {
  const previousLocale = activeLocale.value;
  try {
    setLocale("zh-CN");
    const html = await render(interactionHead, { participants: [
      { id: "child-a", name: "researcher", label: "调查员" },
      { id: "child-b", name: "researcher", label: "调查员" },
      { id: "unresolved-child" },
    ], interactionCount: 4, expanded: false }, Vue.ref([]));
    const text = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    assert.match(text, /2 个 调查员\s*、\s*子智能体 进行了 4 次交互/);
    assert.doesNotMatch(text, /unresolved-child/);
  } finally {
    setLocale(previousLocale);
  }
});

test("real send and both inbox consumers retain original icons and static 18px send / 16px inbox avatars", async () => {
  const sent = await render(send, { toolCall: {
    id: "send-b", name: "SendSubagentMessage", status: "done",
    args: JSON.stringify({ agent_id: "child-b", task: "指令", task_title: "补充" }),
    result: JSON.stringify({ status: "sent" }),
  } });
  assert.ok(sent.includes('data-icon="send-message"'));
  assert.ok(sent.includes("同名代理"));
  assert.ok(sent.includes('data-size="18"'));
  const received = await Promise.all(["inbox.subagent_result", "inbox.subagent_message"].map(noticeKind => render(inbox, {
    noticeKind, sourceAgentId: "child-b", title: "汇报", detail: "正文",
  })));
  for (const html of received) {
    assert.ok(html.includes('data-icon="agent-inbox"'));
    assert.ok(html.includes('data-size="16"'));
  }
  for (const html of [sent, ...received]) {
    assert.equal((html.match(/data-avatar=/g) || []).length, 1);
    assert.ok(html.includes(`data-avatar="${defaultAgentAvatar("reviewer").shape}"`), "发送与收件头像都按定义名称哈希");
    assert.ok(html.includes('data-animated="false"'));
    assert.ok(!html.includes("data-identity="), "explicit avatar must not trigger AgentAvatar identity loading");
  }
  const process = await render(inbox, { noticeKind: "inbox.background_process", sourceAgentId: "child-b", detail: "output" });
  assert.ok(process.includes('data-icon="process-notification"'));
  assert.ok(!process.includes("data-avatar="));
  assert.ok(!process.includes("同名代理"));
});

test("send card offers a single detail action for an issued call with a recipient", async () => {
  const args = JSON.stringify({ agent_id: "child-b", task: "完整指令", task_title: "补充" });
  const toolCall = { id: "send-navigation", name: "SendSubagentMessage", args };
  const issued = await render(send, { toolCall: { ...toolCall, status: "running" } });
  const button = issued.match(/<button\b[^>]*>/)?.[0] ?? "";
  assert.match(button, /aria-description="打开子智能体详情"/);
  assert.doesNotMatch(button, /disabled|aria-expanded/);
  assert.match(issued, /data-icon="arrow-right"/);
  for (const input of [{ ...toolCall, status: "preparing" }, { ...toolCall, status: "done", args: '{"task":"无收件人"}' }]) {
    const html = await render(send, { toolCall: input });
    assert.match(html, /<button\b[^>]*\bdisabled\b/);
    assert.doesNotMatch(html, /data-icon="arrow-right"/);
  }
});

test("clicking the send row opens the recipient directly in the correct session", () => {
  type Element = { tag: string; children: Element[]; attrs: Record<string, unknown>; parent?: Element };
  const element = (tag: string): Element => ({ tag, children: [], attrs: {} });
  const renderer = Vue.createRenderer<Element, Element>({
    createElement: element,
    createText: () => element("text"),
    createComment: () => element("comment"),
    setText: () => {},
    setElementText: () => {},
    patchProp: (node, key, _old, value) => { node.attrs[key] = value; },
    insert: (node, parent, anchor) => {
      node.parent = parent;
      const index = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(index < 0 ? parent.children.length : index, 0, node);
    },
    remove: node => {
      const parent = node.parent;
      if (parent) parent.children.splice(parent.children.indexOf(node), 1);
    },
    parentNode: node => node.parent ?? null,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  });
  const allButtons = (node: Element): Element[] => node.tag === "button" ? [node] : node.children.flatMap(allButtons);
  const reference = { agentId: "child-b", sourceSessionId: "original-session", name: "reviewer", taskTitle: "Original task" };
  for (const isInherited of [false, true]) {
    const opened: sendView.SubagentDispatchView[] = [];
    const sourceOpened: typeof reference[] = [];
    const app = renderer.createApp(send, {
      toolCall: { id: "send-click", name: "SendSubagentMessage", status: "done",
        args: JSON.stringify({ agent_id: "child-b", task_title: "确认结果" }), result: '{"status":"sent"}' },
      onOpenSubagent: (target: sendView.SubagentDispatchView) => opened.push(target),
    });
    app.config.globalProperties.$t = t;
    app.directive("scan", {});
    const agents = isInherited ? Vue.ref([]) : directory;
    app.provide(identity.SUBAGENT_DIRECTORY_KEY, agents);
    app.provide(inheritedContext.INHERITED_SUBAGENT_CONTEXT_KEY, {
      references: Vue.ref([reference]), current: agents, open: target => sourceOpened.push(target),
    });
    const root = element("root");
    app.mount(root);
    try {
      const [button] = allButtons(root);
      assert.equal(allButtons(root).length, 1);
      assert.equal(button.attrs["aria-expanded"], undefined);
      (button.attrs.onClick as () => void)();
      if (isInherited) {
        assert.deepEqual(sourceOpened, [reference]);
        assert.equal(opened.length, 0);
      } else {
        assert.equal(sourceOpened.length, 0);
        assert.equal(opened.length, 1);
        assert.equal(opened[0].childAgentId, "child-b");
        assert.equal(opened[0].task, "确认结果");
        assert.equal(opened[0].sendOrigin, true);
      }
    } finally {
      app.unmount();
    }
  }
});

test("send card translates Worker in both languages from session identity or a historical receipt", async () => {
  const previousCatalog = catalog.value;
  const previousLocale = activeLocale.value;
  catalog.value = [{ state_key: "builtin/worker", source: "builtin", name: "worker", label: "Worker" }];
  const agents = Vue.ref([{ agentId: "child-worker", name: "worker", label: "Worker" }]);
  const noAgents = Vue.ref<identity.SubagentDirectoryEntry[]>([]);
  const args = JSON.stringify({ agent_id: "child-worker", task: "继续处理", task_title: "补充检查" });
  try {
    for (const [locale, action, label] of [["zh-CN", "发送消息", "执行者"], ["en", "Send message", "Worker"]] as const) {
      setLocale(locale);
      const live = await render(send, { toolCall: { id: "send-live", name: "SendSubagentMessage", status: "done", args, result: '{"status":"sent"}' } }, agents);
      const history = await render(send, { toolCall: { id: "send-history", name: "SendSubagentMessage", status: "done", args,
        result: JSON.stringify({ status: "sent", agent_name: "worker", agent_label: "Worker" }) } }, noAgents);
      for (const html of [live, history]) {
        assert.ok(html.includes(action));
        assert.ok(html.includes(`title="${label}"`));
        assert.ok(html.includes("补充检查"));
      }
    }
  } finally {
    catalog.value = previousCatalog;
    setLocale(previousLocale);
  }
});

test("the result and progress cards localize the sender and leave its message title alone", async () => {
  const before = catalog.value;
  const previousLocale = activeLocale.value;
  const agents = Vue.ref([{ agentId: "child-worker", name: "worker", label: "Worker" }]);
  const props = { sourceAgentId: "child-worker", title: "Original task", detail: "Results" };
  try {
    catalog.value = [{ state_key: "builtin/worker", source: "builtin", name: "worker", label: "Worker" }];
    for (const [locale, label, result, progress] of [
      ["zh-CN", "执行者", "最终答复", "中途汇报"], ["en", "Worker", "Final reply", "Progress report"],
    ] as const) {
      setLocale(locale);
      for (const [noticeKind, action] of [["inbox.subagent_result", result], ["inbox.subagent_message", progress]]) {
        const html = await render(inbox, { ...props, noticeKind }, agents);
        assert.ok(html.includes(`title="${label}"`));
        assert.ok(html.includes(action));
        assert.ok(html.includes("Original task"));
      }
    }
    setLocale("zh-CN");
    catalog.value = [{ state_key: "product/worker", source: "local", name: "worker", label: "Custom worker" }];
    assert.match(await render(inbox, { ...props, noticeKind: "inbox.subagent_result" }, agents), /title="Worker"/);
  } finally {
    catalog.value = before;
    setLocale(previousLocale);
  }
});

test("send card requests missing definitions and keeps the recorded recipient label as a fallback", async () => {
  const previousCatalog = catalog.value;
  const previousLocale = activeLocale.value;
  const args = JSON.stringify({ agent_id: "child-worker", task: "继续处理", task_title: "补充检查" });
  const toolCall = { id: "send-worker", name: "SendSubagentMessage", status: "done", args, result: '{"status":"sent"}' };
  const agents = Vue.ref([{ agentId: "child-worker", name: "worker", label: "Worker" }]);
  const noAgents = Vue.ref<identity.SubagentDirectoryEntry[]>([]);
  try {
    setLocale("zh-CN");
    catalog.value = [];
    const requestsBefore = sendCatalogRequests;
    assert.match(await render(send, { toolCall }, noAgents), /title="child-worker"/);
    assert.equal(sendCatalogRequests, requestsBefore);
    assert.match(await render(send, { toolCall }, agents), /title="Worker"/);
    assert.equal(sendCatalogRequests, requestsBefore + 1);

    catalog.value = [{ state_key: "product/worker", source: "local", name: "worker", label: "Renamed custom worker" }];
    agents.value[0].label = "Original custom worker";
    assert.match(await render(send, { toolCall }, agents), /title="Original custom worker"/);
    assert.equal(sendCatalogRequests, requestsBefore + 1);
  } finally {
    catalog.value = previousCatalog;
    setLocale(previousLocale);
  }
});

test("background-process delivery uses its notification icon while Bash retains terminal", async () => {
  const command = await render(bash, { shell: {
    id: "bash-1", name: "Bash", title: "执行命令", command: "npm test", purpose: "运行检查",
    output: "", backgrounded: true, status: "background",
  } });
  const delivery = await render(inbox, {
    noticeKind: "inbox.background_process", title: "命令执行完成", detail: "exit code 0",
  });
  const leadingIcon = (html: string) => html.match(/data-icon="([^"]+)"/)?.[1];
  assert.equal(leadingIcon(command), "terminal");
  assert.equal(leadingIcon(delivery), "process-notification");
  assert.ok(delivery.includes("进程通知"));
  assert.ok(delivery.includes('aria-expanded="false"'));
});

test("missing inbox directory keeps real id; later directory values resolve the actual sender", async () => {
  const agents = Vue.ref<identity.SubagentDirectoryEntry[]>([]);
  const fallback = await render(inbox, { noticeKind: "inbox.subagent_message", sourceAgentId: "child-b" }, agents);
  assert.ok(fallback.includes("child-b"));
  assert.ok(fallback.includes(`data-avatar="${defaultAgentAvatar("child-b").shape}"`));
  agents.value = directory.value;
  const resolved = await render(inbox, { noticeKind: "inbox.subagent_message", sourceAgentId: "child-b" }, agents);
  assert.ok(resolved.includes("同名代理"));
  assert.ok(resolved.includes(`data-avatar="${defaultAgentAvatar("reviewer").shape}"`), "目录到达后按定义名称哈希，不再用目录项上的手选值");
  const noOrigin = await render(inbox, { noticeKind: "inbox.subagent_result" });
  assert.ok(!noOrigin.includes("data-avatar="));
});
