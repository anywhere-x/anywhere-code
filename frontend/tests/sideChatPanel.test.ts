import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { contextSnapshot, runningMetrics } from "../src/services/timeline/usage";
import * as api from "../src/api";
import * as lifecycle from "../src/composables/sideChat";
import * as sendIntents from "../src/composables/sendIntent";
import * as editResends from "../src/composables/editResend";
import * as source from "../src/composables/sideChatSource";
import * as locale from "../src/composables/useLocale";
import * as images from "../src/composables/usePendingUserImages";
import * as bus from "../src/composables/useSessionBus";
import * as references from "../src/composables/referenceContext";
import * as scope from "../src/utils/userScope";
import { notifySessionResourcesClosed } from "../src/utils/sessionResourceLifecycle";
import * as parser from "../src/utils/editorParser";
import * as annotations from "../src/utils/browserAnnotations";
import * as modelConfig from "../src/utils/modelConfig";
import * as permissions from "../src/utils/permissionGroup";
import { appStorage } from "../src/utils/appStorage";
import { clearComposerDraftState as clearActualComposerDraftState } from "../src/utils/composerDraftCache";
import { captureDraftScope } from "../src/utils/useDraftCache";
import * as imageTypes from "../src/types/userImages";
import * as active from "../src/components/chat/activeSubagentProjection";
import * as facts from "../src/components/chat/dispatchCardView";
import * as composer from "../src/composables/useComposerDrafts";
import { createInboxWithdrawal } from "../src/components/chat/inboxWithdrawal";
import { withdrawnComposerDraft } from "../src/composables/withdrawnComposerDraft";
import { findRewindCheckpoint, findSavedRewindCheckpoint } from "@anywhere-x/conversation-data";
import type { InboxView } from "../src/services/timeline/viewTypes";
import type { RunItem, UserMessageItem } from "../src/view/items";
import type { ComposerDraftState } from "../src/composables/useComposerDrafts";
import type { SideChatSourceAnchorDTO } from "../../contracts/side-chat";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
type Host = { tag: string; text: string; props: Record<string, any>; children: Host[]; parent: Host | null };
const node = (tag = ""): Host => ({ tag, text: "", props: {}, children: [], parent: null });
const renderer = Vue.createRenderer<Host, Host>({
  createElement: node, createText: text => ({ ...node(), text }), createComment: () => node(),
  setText: (host, text) => { host.text = text; }, setElementText: (host, text) => { host.text = text; },
  patchProp: (host, key, _, value) => { host.props[key] = value; },
  insert: (host, parent, anchor) => { if (host.parent) host.parent.children.splice(host.parent.children.indexOf(host), 1); host.parent = parent; const at = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(at < 0 ? parent.children.length : at, 0, host); },
  remove: host => { if (host.parent) host.parent.children.splice(host.parent.children.indexOf(host), 1); },
  parentNode: host => host.parent, nextSibling: host => host.parent?.children[host.parent.children.indexOf(host) + 1] ?? null,
});
const text = (host: Host): string => host.text + host.children.map(text).join("");
const find = (host: Host, predicate: (host: Host) => boolean): Host | undefined => predicate(host) ? host : host.children.map(child => find(child, predicate)).find(Boolean);
async function flush() { for (let index = 0; index < 15; index++) { await Promise.resolve(); await Vue.nextTick(); } }
function assertRetiredWorkspaceEntries(root: Host) {
  for (const label of ["切换当前目录", "Git"]) {
    assert.equal(find(root, host => host.props["aria-label"] === label), undefined, `${label} is retired`);
  }
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const sourceAnchor: SideChatSourceAnchorDTO = { session_id: "source", agent_id: "source-main", context_entry_id: "entry", context_rev: 4, seq: 12, idx: 0, entry_key: "source-key", run_id: "source-run" };
/** The panel's locally captured choices; no server call happens before the first message. */
const prepared = (): { overrides: api.SessionChatOverrides } => ({
  overrides: { model_id: "source-model", thinking: "high", runtime_overrides: { permission: { preset: "readonly" },
    workspaces: [{ id: "workspace", device_id: "remote", path: "/source" }], active_workspace_id: "workspace" } },
});
const drafts = new Map<string, ComposerDraftState>();
type DraftRecovery = { key: string; draft: composer.ComposerDraft; scope: NonNullable<ReturnType<typeof captureDraftScope>> };
const editDrafts = new Map<string, string>();
const draftRecoveryListeners = new Set<(recovery: DraftRecovery) => void>();
let instanceSequence = 0;
async function mount(options: {
  instanceId?: string; bound?: boolean; confirm?: () => Promise<unknown>; sourceAvailable?: boolean;
  captured?: api.SessionChatOverrides; agent?: any;
  create?: typeof api.sessions.create; chat?: typeof api.sessions.chat; recover?: typeof api.sessions.recover; remove?: typeof api.sessions.batchDelete;
  clearDraft?: (key: string) => void;
  inbox?: InboxView["items"];
  history?: Array<RunItem | UserMessageItem>;
  withdraw?: typeof api.sessions.withdraw;
  loadDraft?: (key: string) => Promise<ComposerDraftState | null>;
  saveDraft?: (key: string, state: ComposerDraftState) => Promise<boolean>;
} = {}) {
  scope.adoptUserScope("side-panel-owner");
  const instanceId = options.instanceId ?? `side-instance-${++instanceSequence}`;
  const requests: Array<{ kind: string; args: any[] }> = [];
  const events: Array<{ kind: string; value: any }> = [];
  const messages: string[] = [];
  const confirmations: string[] = [];
  const draftWrites: string[] = [], draftDeletes: string[] = [];
  const messagePreparations: Array<{ input: unknown; pending: ReturnType<typeof annotations.prepareAnnotationRequest> }> = [];
  const timelines: Array<{ props: any; agent: Vue.Ref<any>; bus: bus.SessionBus | null; active: unknown; reference: unknown }> = [];
  let input: { props: any; emit: (name: string, ...args: any[]) => void; bus: bus.SessionBus | null; focuses: Array<{ position?: "end"; text: string }> };
  const timeline = Vue.defineComponent({
    props: ["sessionId", "agentId", "pinHeightPx", "allowFork", "allowInboxWithdraw", "prepareInboxRecovery", "editIntent", "sendHtmlAnswer"],
    emits: ["resend"],
    setup(props, { expose, emit }) {
      const agent = Vue.shallowRef(options.agent ?? null);
      const inbox = Vue.ref(options.inbox ?? []);
      const withdrawal = createInboxWithdrawal({
        allowed: () => props.allowInboxWithdraw === true,
        identity: () => JSON.stringify([scope.userScopeVersion(), props.sessionId, props.agentId]),
        unreadArrival: requestId => inbox.value.find(row => row.kind === "user_message" && row.requestId === requestId)?.arrival,
        withdraw: async (requestId, arrival) => {
          requests.push({ kind: "withdraw", args: [props.sessionId, requestId, arrival] });
          const result = options.withdraw
            ? await options.withdraw({ session_id: props.sessionId, request_id: requestId, expected_arrival: arrival })
            : { status: "withdrawn" as const };
          if (result.status === "withdrawn") inbox.value = inbox.value.filter(row => row.arrival !== arrival);
          return result;
        },
        prepareRecovery: requestId => {
          const row = inbox.value.find(item => item.requestId === requestId && item.kind === "user_message");
          return row ? props.prepareInboxRecovery?.(withdrawnComposerDraft(row)) : undefined;
        },
        onMissing: () => messages.push("not_found"),
        onError: error => messages.push(String(error)),
      });
      Vue.watch(inbox, withdrawal.reconcile);
      Vue.onBeforeUnmount(withdrawal.dispose);
      const item = { props, agent, bus: bus.useSessionBus(), active: Vue.inject(active.ACTIVE_SUBAGENTS_KEY, null), reference: Vue.inject(references.REFERENCE_CONTEXT_KEY, null) };
      timelines.push(item);
      Vue.onBeforeUnmount(() => timelines.splice(timelines.indexOf(item), 1));
      expose({ agent, runningMetrics: Vue.computed(() => runningMetrics(agent.value, { rev: 0, items: {} })), pending: Vue.ref([]), subagents: Vue.ref([]), store: { state: { nodes: options.history ?? [] } }, scrollToBottom() {} });
      return () => Vue.h("section", { "aria-label": "conversation timeline" }, [
        `${props.sessionId}:${props.agentId}`,
        ...(options.history ?? []).filter(row => row.kind === "userMessage").map(row =>
          Vue.h("div", { "aria-label": "inline editor" }, [
            Vue.h("button", { onClick: () => emit("resend", row.key, "edited message", { images: [] }) }, "Edit message"),
          ])),
        ...inbox.value.filter(row => row.kind === "user_message").map(row => Vue.h("div", { "aria-label": "未读用户消息" }, [
          row.content,
          ...(props.allowInboxWithdraw === true ? [Vue.h("button", {
            "aria-label": "撤回到输入框", disabled: withdrawal.of(row.requestId!).value,
            onClick: () => withdrawal.withdraw(row.requestId!),
          }, "撤回到输入框")] : []),
        ])),
      ]);
    },
  });
  const inputComponent = Vue.defineComponent({
    props: ["modelText", "images", "annotationImages", "disabled", "running", "selectedModelId", "thinkingMode", "thinkingOptions", "permissionMode", "currentWorkspace", "currentDeviceId", "currentSessionId", "showAttach", "showModelSelect", "showThinkingSelect", "showPermissionSelect", "showDebug", "contextWindow", "throughputReadout", "cacheHitReadout", "models", "clearOnSend", "placeholder", "draftTabs", "activeDraftId", "draftIdPrefix"],
    emits: ["send", "interrupt", "attach", "paste-images", "remove-image", "update:modelText", "update:modelId", "update:thinking", "update:permission", "select-draft", "close-draft", "new-draft"],
    setup(props, { emit, expose }) {
      const focuses: Array<{ position?: "end"; text: string }> = [];
      input = { props, emit, bus: bus.useSessionBus(), focuses };
      expose({
        clear: () => emit("update:modelText", ""),
        focus: (position?: "end") => focuses.push({ position, text: props.modelText }),
        insertContent: (_device: string, _name: string, _path: string, payload: string) => emit("update:modelText", `${props.modelText}${payload}`),
      });
      return () => Vue.h("div", [Vue.h("textarea", { "aria-label": "message", disabled: props.disabled, value: props.modelText, onInput: (event: any) => emit("update:modelText", event.target.value) }),
        Vue.h("button", { disabled: props.disabled, onClick: () => emit("send", props.modelText) }, "Send")]);
    },
  });
  const retiredEntry = (label: string) => Vue.defineComponent({
    setup: () => () => Vue.h("button", { "aria-label": label }),
  });
  const stub = Vue.defineComponent({ setup: () => () => Vue.h("span") });
  let pendingProps: any;
  const pendingPanel = Vue.defineComponent({
    props: ["pending", "selfAgentId", "anchorEl", "boundaryEl", "onAnswerApproval", "onAnswerQuestion", "minimized"],
    setup(props) { pendingProps = props; return () => Vue.h("span"); },
  });
  let picker: { props: any; emit: (name: string, ...args: any[]) => void } | undefined;
  const directoryPicker = Vue.defineComponent({ props: ["deviceId", "modelValue", "selectDir", "switchable"], emits: ["confirm", "cancel"],
    setup(props, { emit }) { picker = { props, emit }; return () => Vue.h("div", { "aria-label": "directory picker" }); } });
  const fakeCache = { items: Vue.ref<any[]>([]), invalidate() {}, get: async () => [], set(items: any[]) { this.items.value = items; } };
  const modelItems = ["source-model", "draft-model", "side-model", "model-A", "model-B"].map(id => ({ id, model: id, thinking_options: [{ value: "off", label: "Off" }, { value: "high", label: "High" }] }));
  const apiStub = { ...api, sessions: { ...api.sessions,
    create: async (config: api.SessionConfig) => { requests.push({ kind: "create", args: [structuredClone(config)] }); return options.create ? options.create(config) : { id: "side", agent_id: "side-main" }; },
    chat: async (...args: Parameters<typeof api.sessions.chat>) => { requests.push({ kind: "chat", args: structuredClone(args) }); return options.chat ? options.chat(...args) : { status: "delivered", reply_id: "side-reply" }; },
    recover: async (...args: Parameters<typeof api.sessions.recover>) => { requests.push({ kind: "recover", args }); return options.recover ? options.recover(...args) : { status: "already_delivered", reply_id: "side-reply" }; },
    rollback: async (...[sessionId, checkpointId, requestId]: Parameters<typeof api.sessions.rollback>) => {
      requests.push({ kind: "rollback", args: [sessionId, checkpointId, requestId] });
      options.history?.splice(0);
      return { status: "rewound", request_id: requestId, session_id: sessionId };
    },
    interrupt: async (...args: any[]) => { requests.push({ kind: "interrupt", args }); },
    confirm: async (...args: any[]) => { requests.push({ kind: "confirm", args }); return { status: "recorded", block_id: args[0].block_id }; },
    batchUpdate: async (ids: string[]) => { requests.push({ kind: "archive", args: [ids] }); return { updated: ids, archived: true, failed: [] }; },
    batchDelete: async (ids: string[]) => { requests.push({ kind: "delete", args: [ids] }); return options.remove ? options.remove(ids) : { deleted: ids, missing: [], failed: [], engine_archive_failed: [] }; },
  } };
  const { descriptor } = parse(readFileSync(new URL("../src/components/chat/SideChatPanel.vue", import.meta.url), "utf8"));
  const compiled = transformSync(compileScript(descriptor, { id: "side-chat-panel", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });
  const modules: Record<string, unknown> = {
    vue: Vue,
    "../../assets/icons/ui/side-chat-source.svg": "/side-chat-source.svg",
    "element-plus/es/components/index.mjs": { ElMessage: { error: (message: string) => messages.push(message), warning: (message: string) => messages.push(message) }, ElMessageBox: { confirm: async (message: string) => { confirmations.push(message); return options.confirm?.(); } } },
    "../../api": apiStub, "../../caches/resources": { sessionsCache: fakeCache, availableModelsCache: { ...fakeCache, items: Vue.ref(modelItems) } },
    "../../composables/sideChat": lifecycle, "../../composables/sideChatSource": source, "../../composables/useLocale": locale,
    "../../composables/useComposerDrafts": composer,
    "../../composables/sendIntent": sendIntents,
    "../../composables/editResend": editResends,
    "@anywhere-x/conversation-data": { findRewindCheckpoint, findSavedRewindCheckpoint },
    "../../utils/appStorage": { appStorage: {
      getItem: (key: string) => editDrafts.get(key) ?? null,
      setItemDurable: (key: string, value: string) => { editDrafts.set(key, value); return { status: "persisted" }; },
      removeItem: (key: string) => { editDrafts.delete(key); },
    } },
    "../../composables/usePendingUserImages": images, "../../composables/useSessionBus": bus, "../../composables/referenceContext": references,
    "../../services/engineSelection": { applySessionArchiveState: (ids: string[], archived: boolean) => { if (archived) notifySessionResourcesClosed(ids); }, resolveEngineSession: async (id: string) => {
      requests.push({ kind: "source-binding", args: [id] }); return { identity: { product_session_id: id }, state: { captureCreationTarget: (binding: any) => {
        assert.equal(binding.product_session_id, "source"); return { connection_id: "source-connection", window_id: "source-window", selection_revision: "42" }; } } };
    } },
    "../../utils/composerDraftCache": {
      loadComposerDraftState: async (key: string) => options.loadDraft ? options.loadDraft(key) : structuredClone(drafts.get(key) ?? null),
      saveComposerDraftState: async (key: string, value: ComposerDraftState) => {
        draftWrites.push(key);
        if (options.saveDraft && !await options.saveDraft(key, value)) return false;
        drafts.set(key, JSON.parse(JSON.stringify(value))); return true;
      },
      appendWithdrawnDraft: async (key: string, draft: composer.ComposerDraft, capturedScope: DraftRecovery["scope"]) => {
        const state = drafts.get(key) ?? { activeId: draft.id, drafts: [] };
        if (!state.drafts.some(item => item.sourceRequestId === draft.sourceRequestId)) state.drafts.push(draft);
        state.activeId = draft.id;
        drafts.set(key, JSON.parse(JSON.stringify(state)));
        for (const listener of draftRecoveryListeners) listener({ key, draft, scope: capturedScope });
        return true;
      },
      onWithdrawnDraftStored: (listener: (recovery: DraftRecovery) => void) => {
        draftRecoveryListeners.add(listener);
        return () => draftRecoveryListeners.delete(listener);
      },
      clearComposerDraftState: (key: string) => { draftDeletes.push(key); options.clearDraft?.(key); drafts.delete(key); },
    },
    "../../utils/useDraftCache": { captureDraftScope: () => ({ owner: "side-panel-owner", generation: scope.userScopeVersion() }) },
    "../../utils/userScope": scope, "../../utils/editorParser": parser, "../../utils/modelConfig": modelConfig,
    "../../utils/annotationToken": { encodeAnnotationToken: (payload: any) => `@annotation[stub:${payload?.kind}]`, ANNOTATION_TEXT_LIMIT: 500 },
    "../../utils/browserAnnotations": { ...annotations, prepareAnnotationRequest: (...args: Parameters<typeof annotations.prepareAnnotationRequest>) => {
      const pending = annotations.prepareAnnotationRequest(...args);
      messagePreparations.push({ input: structuredClone(args), pending });
      return pending;
    } },
    "../../utils/permissionGroup": permissions, "../common/FilePicker.vue": directoryPicker, "../../types/userImages": imageTypes,
    "./activeSubagentProjection": active, "./dispatchCardView": facts,
    "../../services/timeline/usage": { contextSnapshot },
    "./RunStatusStrip.vue": Vue.defineComponent({
      props: ["metrics"], setup: (props, { slots }) => () => [slots.default?.(), Vue.h("span", { "data-metrics": props.metrics })],
    }), "./ChatIcon.vue": stub, "./ChatInput.vue": inputComponent, "./ChatSkeletonTimeline.vue": timeline,
    "./ContextPanel.vue": stub,
    "./DeviceWorkspaceBar.vue": retiredEntry("切换当前目录"), "./WorkspaceGitBadge.vue": retiredEntry("Git"),
    "./PendingRequestsPanel.vue": pendingPanel, "./ScrollToBottomButton.vue": stub,
  };
  const module = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", compiled.code)((name: string) => { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; }, module, module.exports);
  const props = Vue.reactive({ instanceId, sourceSessionId: "source", sourceAgentId: "source-main", active: true,
    sessionId: options.bound ? "side" : undefined, agentId: options.bound ? "side-main" : undefined,
    sourceAvailable: options.sourceAvailable ?? false, captured: { ...prepared().overrides, ...options.captured,
      runtime_overrides: { ...prepared().overrides.runtime_overrides, ...options.captured?.runtime_overrides } } });
  const panelRef = Vue.ref<{ beforeClose(): Promise<boolean> }>();
  const outerBusEvents: unknown[] = [];
  let outerBus: bus.SessionBus;
  const outerActive = Vue.ref<any[]>([{ child_agent_id: "left-child" }]);
  const wrapper = Vue.defineComponent({ setup() {
    outerBus = bus.provideSessionBus();
    outerBus.on(bus.SESSION_BUS_EVENTS.openFile, value => outerBusEvents.push(value));
    Vue.provide(active.ACTIVE_SUBAGENTS_KEY, outerActive);
    return () => Vue.h(module.exports.default, { ...props, ref: panelRef,
      onBound: (value: any) => events.push({ kind: "bound", value }), "onTitle-change": (value: any) => events.push({ kind: "title", value }),
      "onSource-anchor": (value: any) => events.push({ kind: "anchor", value }), "onOpen-file": (value: any) => events.push({ kind: "file", value }),
      "onOpen-browser-link": (value: string) => events.push({ kind: "browser-link", value }),
      "onLocate-source": (value: any) => events.push({ kind: "locate", value }),
    });
  } });
  const app = renderer.createApp(wrapper);
  app.component("el-dialog", Vue.defineComponent({ props: ["modelValue"], setup(props, { slots }) { return () => props.modelValue ? Vue.h("div", slots.default?.()) : null; } }));
  const root = node();
  app.mount(root);
  await flush();
  return { root, props, requests, events, messages, confirmations, timelines, outerBusEvents, draftWrites, draftDeletes, messagePreparations, panel: () => panelRef.value!,
    input: () => input!, picker: () => picker, pending: () => pendingProps, outerBus: () => outerBus!, outerActive,
    async enter(value: string) { input!.emit("update:modelText", value); await flush(); },
    async send(value = "hello") { await this.enter(value); input!.emit("send", value); await flush(); },
    unmount() { app.unmount(); },
    dispose() { app.unmount(); lifecycle.forgetSideChat(instanceId); drafts.delete(`side-chat:${instanceId}`); },
  };
}

test("welcome mounts only the bottom composer; unsent close never prompts or creates", async () => {
  const mounted = await mount();
  try {
    assert.match(text(mounted.root), /开启一段侧聊/);
    assert.equal(mounted.timelines.length, 0);
    assert.deepEqual(mounted.requests, []);
    await mounted.enter("unsent draft");
    assert.equal(await mounted.panel().beforeClose(), true);
    assert.deepEqual(mounted.confirmations, []);
    assert.deepEqual(mounted.requests, []);
  } finally { mounted.dispose(); }
});

test("unread side messages withdraw into their own draft tab without replacing the current input", async () => {
  const receipt = deferred<Awaited<ReturnType<typeof api.sessions.withdraw>>>();
  const mounted = await mount({ bound: true, inbox: [{ arrival: 1, kind: "user_message", title: "", requestId: "queued-side", content: "取回编辑", attachments: [] }], withdraw: () => receipt.promise });
  try {
    await mounted.enter("正在写的新草稿");
    const button = find(mounted.root, host => host.props["aria-label"] === "撤回到输入框");
    assert.ok(button, "Side Chat must enable the shared unread withdrawal action");
    const task = button.props.onClick();
    await flush();
    assert.deepEqual(mounted.requests.filter(request => request.kind === "withdraw").map(request => request.args), [["side", "queued-side", 1]]);
    assert.equal(mounted.input().props.modelText, "正在写的新草稿", "await the authoritative withdrawal receipt");
    assert.deepEqual(mounted.input().focuses, []);
    receipt.resolve({ status: "withdrawn" }); await task; await flush();
    assert.equal(mounted.input().props.modelText, "取回编辑");
    assert.deepEqual(mounted.input().focuses, [{ position: "end", text: "取回编辑" }]);
    assert.equal(mounted.input().props.draftTabs.length, 2);
    assert.equal(mounted.input().props.draftTabs.filter((tab: any) => tab.origin === "withdrawn").length, 1);
    const original = mounted.input().props.draftTabs.find((tab: any) => tab.origin !== "withdrawn");
    mounted.input().emit("select-draft", original.id); await flush();
    assert.equal(mounted.input().props.modelText, "正在写的新草稿");
    assert.deepEqual(mounted.outerBusEvents, []);
    assert.ok(mounted.draftWrites.every(key => key === `side-chat:${mounted.props.instanceId}`));
  } finally { mounted.dispose(); }
});

test("not_found and failed side withdrawals retain the current draft", async context => {
  for (const mode of ["not_found", "failed"] as const) await context.test(mode, async () => {
    const mounted = await mount({ bound: true, inbox: [{ arrival: 1, kind: "user_message", title: "", requestId: "queued-side", content: "未消费", attachments: [] }],
      withdraw: async () => { if (mode === "failed") throw new Error("withdraw failed"); return { status: "not_found" }; } });
    try {
      await mounted.enter("keep this");
      const button = find(mounted.root, host => host.props["aria-label"] === "撤回到输入框");
      assert.ok(button); await button.props.onClick(); await flush();
      assert.equal(mounted.input().props.modelText, "keep this");
      assert.equal(mounted.input().props.draftTabs.length, 1);
      assert.equal(mounted.messages.length, 1);
    } finally { mounted.dispose(); }
  });
});

test("side withdrawal stays unavailable until every saved draft has restored", async () => {
  const instanceId = `loading-recovery-${++instanceSequence}`;
  const saved: ComposerDraftState = { activeId: "saved-A", drafts: [
    { id: "saved-A", text: "original A", images: [{ id: "pic", location: { deviceId: "remote", path: "/old.png" } }] },
    { id: "saved-B", text: "original B", images: [] },
  ] };
  const gate = deferred<ComposerDraftState | null>();
  drafts.set(`side-chat:${instanceId}`, saved);
  const mounted = await mount({ instanceId, bound: true, loadDraft: () => gate.promise,
    inbox: [{ arrival: 1, kind: "user_message", title: "", requestId: "queued", content: "withdraw later", attachments: [] }] });
  try {
    assert.equal(find(mounted.root, host => host.props["aria-label"] === "撤回到输入框"), undefined);
    assert.throws(() => mounted.timelines[0].props.prepareInboxRecovery(withdrawnComposerDraft({ requestId: "queued", content: "withdraw later" })));
    assert.deepEqual(mounted.draftWrites, [], "uninitialized input cannot replace saved drafts");
    assert.deepEqual(mounted.requests, []);
    gate.resolve(structuredClone(saved)); await flush();
    assert.equal(mounted.input().props.modelText, "original A");
    assert.equal(mounted.input().props.draftTabs.length, 2);
    assert.equal(mounted.input().props.images.length, 1);
    assert.ok(find(mounted.root, host => host.props["aria-label"] === "撤回到输入框"));
  } finally { mounted.dispose(); }
});

test("late side withdrawal reaches a remounted composer without replacing its current draft", async () => {
  const instanceId = `late-recovery-${++instanceSequence}`;
  const receipt = deferred<Awaited<ReturnType<typeof api.sessions.withdraw>>>();
  const first = await mount({ instanceId, bound: true, inbox: [{ arrival: 1, kind: "user_message", title: "", requestId: "late-side", content: "late recovery", attachments: [] }], withdraw: () => receipt.promise });
  await first.enter("before navigation");
  const button = find(first.root, host => host.props["aria-label"] === "撤回到输入框");
  assert.ok(button); const task = button.props.onClick();
  first.unmount(); await flush();
  const next = await mount({ instanceId, bound: true });
  try {
    await next.enter("newly typed after return");
    receipt.resolve({ status: "withdrawn" }); await task; await flush();
    assert.equal(next.input().props.modelText, "late recovery");
    const old = next.input().props.draftTabs.find((tab: any) => tab.origin !== "withdrawn");
    next.input().emit("select-draft", old.id); await flush();
    assert.equal(next.input().props.modelText, "newly typed after return");
    assert.equal(first.requests.filter(request => request.kind === "withdraw").length, 1);
    assert.equal(next.requests.some(request => request.kind === "withdraw"), false);
  } finally { next.dispose(); }
});

test("host closure before a withdrawal receipt cannot recreate a retired side draft", async () => {
  const instanceId = `closed-recovery-${++instanceSequence}`;
  const receipt = deferred<Awaited<ReturnType<typeof api.sessions.withdraw>>>();
  const mounted = await mount({ instanceId, bound: true, inbox: [{ arrival: 1, kind: "user_message", title: "", requestId: "closed-side", content: "retired", attachments: [] }], withdraw: () => receipt.promise });
  try {
    const button = find(mounted.root, host => host.props["aria-label"] === "撤回到输入框");
    assert.ok(button); const task = button.props.onClick(); await flush();
    notifySessionResourcesClosed(["source"], [], ["side"]);
    drafts.delete(`side-chat:${instanceId}`);
    receipt.resolve({ status: "withdrawn" }); await task; await flush();
    assert.equal(drafts.has(`side-chat:${instanceId}`), false);
    assert.equal(find(mounted.root, host => host.tag === "textarea"), undefined);
  } finally { mounted.dispose(); }
});

test("an old accepted message cannot clear an identical new draft after a cleanup storage failure", async () => {
  const instanceId = `accepted-new-draft-${++instanceSequence}`;
  let failClear = true;
  const first = await mount({ instanceId, saveDraft: async (_key, state) => {
    if (failClear && state.drafts.length === 1 && !state.drafts[0].text) { failClear = false; return false; }
    return true;
  } });
  await first.send("same message");
  assert.equal(first.input().props.modelText, "");
  await first.enter("same message"); first.unmount(); await flush();
  const next = await mount({ instanceId, bound: true });
  try {
    assert.equal(next.input().props.modelText, "same message");
    assert.equal(first.requests.filter(request => request.kind === "chat").length, 1, "the new draft has not been sent");
  } finally { next.dispose(); }
});

test("first send uses source binding and complete captured choices, then immediately binds its own timeline", async () => {
  const delivery = deferred<any>();
  const captured = { ...prepared().overrides, model_id: "draft-model" };
  const mounted = await mount({ captured, chat: () => delivery.promise });
  try {
    await mounted.send("first side message");
    assert.equal(mounted.timelines.length, 1);
    assert.equal(mounted.timelines[0].props.sessionId, "side");
    assert.equal(mounted.timelines[0].props.agentId, "side-main");
    assert.equal(mounted.timelines[0].props.allowFork, false, "Side Chat explicitly disables Fork despite the timeline's enabled default");
    assert.deepEqual(mounted.events.find(event => event.kind === "bound")?.value, { sessionId: "side", agentId: "side-main" });
    const create = mounted.requests.find(request => request.kind === "create")!.args[0];
    assert.equal(create.connection_id, "source-connection");
    assert.equal(create.window_id, "source-window");
    assert.equal(create.selection_revision, "42");
    assert.deepEqual(create.side_chat_source, { session_id: "source" });
    assert.deepEqual(create.side_chat_captured, { ...captured, runtime_overrides: { ...captured.runtime_overrides } });
    assert.ok(create.request_id);
    assert.equal(create.title, "first side message");
    delivery.resolve({ status: "delivered", reply_id: "reply" });
    await flush();
    assert.equal(mounted.input().props.modelText, "");
    await mounted.enter("draft while switching");
    mounted.props.active = false;
    await flush();
    assert.equal(mounted.timelines.length, 0, "the hidden view releases its timeline");
    mounted.props.active = true;
    await flush();
    assert.equal(mounted.timelines.length, 1);
    assert.equal(mounted.timelines[0].props.sessionId, "side");
    assert.equal(mounted.input().props.modelText, "draft while switching");
    await mounted.send("second");
    assert.equal(mounted.requests.filter(request => request.kind === "create").length, 1);
  } finally { mounted.dispose(); }
});

test("first delivery failure preserves the draft and timeline and queries the original request", async () => {
  const mounted = await mount({ chat: async () => { throw new Error("network failure"); }, confirm: async () => { throw "cancel"; } });
  try {
    await mounted.send("keep me");
    assert.match(text(mounted.root), /network failure/);
    assert.equal(mounted.input().props.modelText, "keep me");
    assert.equal(mounted.timelines.length, 1);
    assert.equal(await mounted.panel().beforeClose(), false);
    assert.equal(mounted.confirmations.length, 1);
    const retry = find(mounted.root, host => host.tag === "button" && text(host) === "查询送达状态");
    assert.ok(retry);
    retry.props.onClick();
    await flush();
    const posts = mounted.requests.filter(request => request.kind === "chat");
    assert.equal(posts.length, 1);
    assert.deepEqual(mounted.requests.find(request => request.kind === "recover")?.args, ["side", posts[0].args[1].request_id]);
    assert.equal(mounted.confirmations.length, 1, "the query did not prompt for confirmation");
    assert.equal(mounted.requests.filter(request => request.kind === "create").length, 1);
    assert.equal(mounted.input().props.modelText, "");
  } finally { mounted.dispose(); }
});

test("a lost edit delivery can be checked by original request after remount without another rewind or send", async () => {
  const instanceId = `edit-receipt-${++instanceSequence}`;
  const checkpointId = "side-rewind-checkpoint";
  const workspaces = [{ id: "own-workspace", device_id: "side-device", path: "/retained-side" }];
  const first = await mount({ instanceId, bound: true,
    agent: {
      status: "idle", model: { id: "model-A", thinking_level: "off" }, permission: { preset: "readonly" },
      workspace: { id: "own-workspace", cwd: "/retained-side", spaces: [{ id: "own-workspace", device: "side-device", cwd: "/retained-side" }] },
    },
    history: [
      { kind: "userMessage", key: "original-message", rev: 1, requestId: "original", text: "original text" },
      { kind: "run", key: "side-run", rev: 1, runId: "side-run", terminal: true,
        trigger: { kind: "user_message", requestId: "original" }, triggerEntryKey: "original-message", rewindCheckpointId: checkpointId },
    ],
    chat: async () => { throw new Error("edit receipt lost"); },
  });
  try {
    assertRetiredWorkspaceEntries(first.root);
    assert.ok(find(first.root, host => host.props["aria-label"] === "inline editor"));
    assert.equal(first.timelines[0].props.editIntent.value.currentWorkspace, "/retained-side");
    assert.equal(first.timelines[0].props.editIntent.value.currentDeviceId, "side-device");
    find(first.root, host => host.tag === "button" && text(host) === "Edit message")!.props.onClick();
    await flush();
    assert.deepEqual(first.requests.map(request => request.kind), ["rollback", "chat"]);
    assert.deepEqual(first.requests[0].args.slice(0, 2), ["side", checkpointId]);
    assert.equal(first.requests[1].args[2].runtime_overrides.active_workspace_id, "own-workspace");
    assert.deepEqual(first.requests[1].args[2].runtime_overrides.workspaces, workspaces);
    assert.equal(first.messages.at(-1), "edit receipt lost");
  } finally { first.unmount(); }
  const next = await mount({ instanceId, bound: true });
  try {
    assert.match(text(next.root), /edited message/);
    const check = find(next.root, host => host.tag === "button" && text(host) === "查询送达状态");
    assert.ok(check);
    await check.props.onClick();
    await flush();
    const requestId = first.requests[1].args[1].request_id;
    assert.deepEqual(next.requests, [{ kind: "recover", args: ["side", requestId] }]);
    assert.equal(next.confirmations.length, 0);
    assert.doesNotMatch(text(next.root), /edited message/);
  } finally { next.dispose(); }
});

test("instance draft and existing images restore across navigation unmount without creating or deleting a session", async () => {
  const instanceId = `draft-navigation-${++instanceSequence}`;
  drafts.set(`side-chat:${instanceId}`, { activeId: instanceId, drafts: [{ id: instanceId, text: "with picture", images: [{ id: "picture", name: "picture.png", media_type: "image/png", data: "data:image/png;base64,YQ==" }] }] });
  const first = await mount({ instanceId });
  assert.equal(first.input().props.images.length, 1);
  await first.enter("edited draft");
  first.unmount();
  await flush();
  assert.deepEqual(first.requests, []);
  const next = await mount({ instanceId });
  try {
    assert.equal(next.input().props.modelText, "edited draft");
    assert.equal(next.input().props.images.length, 1, "unmount must capture attachments before releasing image previews");
    await next.send("edited draft");
    const post = first.requests.find(request => request.kind === "chat")!;
    assert.equal(post.args[0], "side");
    assert.deepEqual(post.args[1].images, [{ id: "picture", name: "picture.png", media_type: "image/png", data: "data:image/png;base64,YQ==" }]);
  } finally { next.dispose(); }
});

test("navigation unmount cancels draft timers before image preview cleanup can overwrite saved attachments", async context => {
  const timers = new Map<number, () => void>();
  let sequence = 0;
  context.mock.method(globalThis, "setTimeout", ((callback: () => void) => { const id = ++sequence; timers.set(id, callback); return id; }) as any);
  context.mock.method(globalThis, "clearTimeout", ((id: number) => { timers.delete(id); }) as any);
  const instanceId = `unmount-images-${++instanceSequence}`;
  const key = `side-chat:${instanceId}`;
  drafts.set(key, { activeId: "image-A", drafts: [
    { id: "image-A", text: "A", images: [{ id: "img-A", location: { deviceId: "remote", path: "/a.png" } }] },
    { id: "image-B", text: "B", images: [{ id: "img-B", location: { deviceId: "remote", path: "/b.png" } }] },
  ] });
  const first = await mount({ instanceId });
  await first.enter("A edited");
  first.unmount(); await flush();
  assert.equal(timers.size, 0, "preview release on unmount must not start a new save timer");
  for (const callback of timers.values()) callback();
  await flush();
  assert.deepEqual(drafts.get(key)?.drafts.map(draft => draft.images.length), [1, 1]);
  const next = await mount({ instanceId });
  try {
    assert.equal(next.input().props.modelText, "A edited");
    assert.equal(next.input().props.images.length, 1);
    next.input().emit("select-draft", "image-B"); await flush();
    assert.equal(next.input().props.images.length, 1);
  } finally { next.dispose(); }
});

test("a post accepted after navigation clears only its restored draft and a repeated new message gets fresh IDs", async () => {
  const instanceId = `accepted-navigation-${++instanceSequence}`;
  const delivery = deferred<any>();
  let posts = 0;
  const first = await mount({ instanceId, chat: async () => ++posts === 1 ? delivery.promise : { status: "delivered", reply_id: "next-reply" } });
  await first.send("same message");
  first.unmount();
  delivery.resolve({ status: "delivered", reply_id: "first-reply" });
  await flush();
  const next = await mount({ instanceId, bound: true });
  try {
    assert.equal(next.input().props.modelText, "", "a confirmed late acceptance must not restore an already sent draft");
    await next.send("same message");
    const messages = first.requests.filter(request => request.kind === "chat");
    assert.equal(messages.length, 2);
    assert.notEqual(messages[0].args[1].request_id, messages[1].args[1].request_id);
  } finally { next.dispose(); }
});

function annotationDraft(instanceId: string) {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const annotation = { id: "00000000-0000-4000-8000-000000000001", imageId: "00000000-0000-4000-8000-000000000101",
    source: { tabId: "side-browser", url: "https://example.test/side", generation: 1 }, descriptor: "button#target", comment: "side annotation comment" };
  const images = [
    { id: "ordinary-image", name: "ordinary.png", media_type: "image/png" as const, data: `data:image/png;base64,${png}` },
    { id: annotation.imageId, name: "annotation.png", media_type: "image/png" as const, data: `data:image/png;base64,${png}`, annotation },
  ];
  const text = `review ${annotations.annotationToken({ id: annotation.id, descriptor: annotation.descriptor, comment: annotation.comment })}`;
  return { text, images, state: { activeId: instanceId, drafts: [{ id: instanceId, text, images }] } };
}

test("side annotation input uses ordinary preparation for exact content/images/metadata, then reuses it on retry without re-preparing the source", async () => {
  const instanceId = `annotation-send-${++instanceSequence}`, draft = annotationDraft(instanceId);
  drafts.set(`side-chat:${instanceId}`, draft.state);
  const posted: api.SessionChatInput[] = [];
  let fail = true;
  const mounted = await mount({ instanceId, chat: async (sessionId, input) => {
    assert.equal(sessionId, "side"); posted.push(input);
    if (fail) throw new Error("annotation delivery response lost");
    return { status: "already_delivered", reply_id: "reply" };
  } });
  try {
    assert.equal(mounted.input().props.annotationImages.length, 2);
    assert.equal(mounted.input().props.annotationImages[1].annotation.comment, "side annotation comment");
    assert.equal(mounted.input().props.images.length, 1, "annotation screenshots are inline input references, not duplicate gallery items");
    await mounted.send(draft.text);
    assert.equal(mounted.messagePreparations.length, 1);
    await mounted.messagePreparations[0].pending; await flush();
    const expected = await annotations.prepareAnnotationRequest({ sourceText: draft.text, content: parser.parseEditorContent(draft.text).bodyText, images: draft.images }, await imageTypes.storedImagesToRequest(draft.images));
    const { request_id, ...actual } = posted[0];
    assert.ok(request_id); assert.deepEqual(actual, expected);
    assert.equal(actual.metadata, undefined, "self-describing tokens write no annotation metadata");
    assert.equal(mounted.requests.filter(request => request.kind === "create").length, 1);
    const retry = find(mounted.root, host => host.tag === "button" && text(host) === "查询送达状态");
    assert.ok(retry); fail = false;
    await retry.props.onClick(); await flush();
    assert.equal(posted.length, 1); assert.ok(Object.isFrozen(posted[0]));
    assert.deepEqual(mounted.requests.find(request => request.kind === "recover")?.args, ["side", request_id]);
    assert.equal(mounted.messagePreparations.length, 1);
    assert.equal(mounted.input().props.annotationImages.length, 0);
    await mounted.send("ordinary follow-up");
    await mounted.messagePreparations[1].pending; await flush();
    assert.equal(mounted.messagePreparations.length, 2);
    assert.equal(posted[1].content, "ordinary follow-up"); assert.deepEqual(posted[1].images, []);
    assert.equal(posted[1].metadata, undefined);
    assert.equal(mounted.requests.filter(request => request.kind === "create").length, 1);
  } finally { mounted.dispose(); }
});

test("removing a side annotation token drops only its screenshot before ordinary preparation", async () => {
  const instanceId = `annotation-remove-${++instanceSequence}`, draft = annotationDraft(instanceId);
  drafts.set(`side-chat:${instanceId}`, draft.state);
  const mounted = await mount({ instanceId });
  try {
    await mounted.enter("annotation removed");
    assert.deepEqual(mounted.input().props.annotationImages.map((image: any) => image.id), ["ordinary-image"]);
    await mounted.send("annotation removed");
    await mounted.messagePreparations[0].pending; await flush();
    const post = mounted.requests.find(request => request.kind === "chat")!.args[1];
    assert.equal(post.content, "annotation removed"); assert.equal(post.images.length, 1);
    assert.equal(post.images[0].id, "ordinary-image"); assert.equal(post.metadata, undefined);
  } finally { mounted.dispose(); }
});

test("local file/content bus and observation providers never reach the source composer", async () => {
  const mounted = await mount({ bound: true });
  try {
    assert.notEqual(mounted.input().bus, mounted.outerBus());
    assert.notEqual(mounted.timelines[0].active, mounted.outerActive);
    mounted.input().bus!.emit(bus.SESSION_BUS_EVENTS.openFile, { deviceId: "remote", path: "/side/file" });
    assert.deepEqual(mounted.outerBusEvents, []);
    assert.deepEqual(mounted.events.find(event => event.kind === "file")?.value, { deviceId: "remote", path: "/side/file" });
    mounted.outerBus().emit(bus.SESSION_BUS_EVENTS.contentRefPicked, { deviceId: "left", filename: "left", path: "/left", payload: "left content" });
    await flush();
    assert.equal(mounted.input().props.modelText, "");
    mounted.input().bus!.emit(bus.SESSION_BUS_EVENTS.contentRefPicked, { deviceId: "side", filename: "side", path: "/side", payload: "side content" });
    await flush();
    assert.equal(mounted.input().props.modelText, "side content");
  } finally { mounted.dispose(); }
});

test("active bound side timeline forwards only its own session browser URL through the panel event", async () => {
  const mounted = await mount({ bound: true });
  try {
    const localBus = mounted.timelines[0].bus!;
    const request = {sessionId: "side", url: "https://example.test/side?q=a%20b&lang=中文#target"};
    const links = () => mounted.events.filter(event => event.kind === "browser-link").map(event => event.value);
    assert.notEqual(localBus, mounted.outerBus());
    localBus.emit(bus.SESSION_BUS_EVENTS.openBrowserLink, request);
    assert.deepEqual(links(), [request.url]);
    localBus.emit(bus.SESSION_BUS_EVENTS.openBrowserLink, {...request, sessionId: "source"});
    mounted.outerBus().emit(bus.SESSION_BUS_EVENTS.openBrowserLink, request);
    assert.deepEqual(links(), [request.url], "foreign sessions and the outer bus cannot open a side link");
    mounted.props.active = false; await flush();
    localBus.emit(bus.SESSION_BUS_EVENTS.openBrowserLink, {...request, url: "https://example.test/hidden"});
    mounted.props.active = true; await flush();
    assert.deepEqual(links(), [request.url], "an inactive request must not replay on activation");
    localBus.emit(bus.SESSION_BUS_EVENTS.openBrowserLink, {...request, url: "https://example.test/visible"});
    assert.deepEqual(links(), [request.url, "https://example.test/visible"]);
    assert.deepEqual(mounted.requests, [], "the panel forwards intent; it does not create another session");
  } finally { mounted.dispose(); }
});

test("unbound, closed or stale-owner side panels discard local browser-link requests", async context => {
  for (const boundary of ["unbound", "closed", "owner"] as const) await context.test(boundary, async () => {
    const mounted = await mount({bound: boundary !== "unbound"});
    try {
      const localBus = mounted.input().bus!;
      if (boundary === "closed") assert.equal(await mounted.panel().beforeClose(), true);
      if (boundary === "owner") scope.adoptUserScope("different-side-owner");
      localBus.emit(bus.SESSION_BUS_EVENTS.openBrowserLink, {sessionId: "side", url: "https://example.test/stale"});
      await flush();
      assert.deepEqual(mounted.events.filter(event => event.kind === "browser-link"), []);
      if (boundary === "unbound") assert.deepEqual(mounted.requests, []);
    } finally { mounted.dispose(); }
  });
});

test("source location is parent-gated, restores its metadata anchor and emits the actual control element", async () => {
  const mounted = await mount({ bound: true, agent: { metadata: { kind: "side_chat", source_session_id: "source", source_agent_id: "source-main", source_anchor: sourceAnchor } } });
  try {
    assert.deepEqual(mounted.events.find(event => event.kind === "anchor" && event.value)?.value, sourceAnchor);
    const button = find(mounted.root, host => host.props["aria-label"] === "查看从哪里开始");
    assert.ok(button, "the continuation control stays in a fixed position even before its target is loaded");
    assert.notEqual(button.props.disabled, true);
    mounted.props.sourceAvailable = true;
    await flush();
    button.props.onClick({ currentTarget: button });
    assert.equal(mounted.events.find(event => event.kind === "locate")?.value.element, button);
  } finally { mounted.dispose(); }
});

test("bottom stop and pending answers target the side session", async () => {
  const mounted = await mount({ bound: true, agent: { status: "running", runId: "side-run", metadata: null } });
  try {
    assert.equal(mounted.input().props.running, true);
    mounted.input().emit("interrupt");
    await flush();
    const stop = mounted.requests.find(request => request.kind === "interrupt");
    assert.deepEqual(stop?.args, ["side", "side-run"]);
    assert.equal(mounted.pending().selfAgentId, "side-main");
    await mounted.pending().onAnswerApproval("approval", true, null);
    await mounted.pending().onAnswerQuestion("question", "answer", "resolved", null);
    assert.deepEqual(mounted.requests.filter(request => request.kind === "confirm").map(request => request.args), [
      [{ session_id: "side", block_id: "approval", response: { kind: "approval", decision: "approved" } }],
      [{ session_id: "side", block_id: "question", response: { kind: "tool_result", content: "answer", outcome: "resolved" } }],
    ]);
    assert.equal(mounted.requests.some(request => request.kind === "prepare"), false);
  } finally { mounted.dispose(); }
});

test("side stop waits for an engine-declared Run identity", async () => {
  const mounted = await mount({ bound: true, agent: { status: "running", runId: null, metadata: null } });
  try {
    mounted.input().emit("interrupt");
    await flush();
    assert.equal(mounted.requests.some(request => request.kind === "interrupt"), false);
  } finally { mounted.dispose(); }
});

test("side strip keeps its own session hit rate and last speed after completion", async () => {
  const mounted = await mount({ bound: true, agent: {
    status: "running", runId: "side-run", lastCall: { firstTokenMs: 250, tokensPerS: 18.3 },
    runUsage: { cacheHitRate: 0.25 }, sessionUsage: { cacheHitRate: 0.67 },
  } });
  try {
    const strip = () => find(mounted.root, node => node.props["data-metrics"])?.props["data-metrics"];
    const metrics = { tps: 18.3, firstTokenMs: 250, totalTokens: null, cacheHitRate: 0.67 };
    assert.deepEqual(strip(), metrics);
    mounted.timelines[0].agent.value = { ...mounted.timelines[0].agent.value, status: "idle", runId: null, runUsage: null };
    await flush();
    assert.deepEqual(strip(), metrics);
  } finally { mounted.dispose(); }
});

test("side composer keeps its own timeline's debug ring without performance readouts after a settled call", async () => {
  const mounted = await mount({ bound: true, agent: {
    status: "idle", rev: 11, metadata: null,
    contextUsage: { used: 10, window: 100, basis: "usage", complete: true },
    lastCall: { firstTokenMs: null, textFirstMs: null, thoughtMs: null, durationMs: 10000,
      tokensPerS: 12.3, completionTokens: 123, promptTokens: 100, cachedTokens: 83, cacheCreationTokens: 0 },
  } });
  try {
    const { props } = mounted.input();
    assert.equal(props.showDebug, true);
    assert.deepEqual(props.contextWindow.identity, { sessionId: "side", agentId: "side-main", revision: 11 });
    assert.equal(props.contextWindow.used, 10);
    assert.equal(props.throughputReadout, undefined);
    assert.equal(props.cacheHitReadout, undefined);
  } finally { mounted.dispose(); }
});

test("a card confirmation stays in its bound side session, leaves drafts intact and never leaks into a later message", async () => {
  const mounted = await mount({ captured: { ...prepared().overrides, model_id: "model-A" } });
  try {
    await mounted.send("first ordinary message");
    await mounted.enter("keep the draft");
    const sendCard = mounted.timelines[0].props.sendHtmlAnswer;
    const action = { answer_id: "card:21", block: 0, text: "Selected B", data: { choice: "B", options: [1, 2] } };
    assert.equal(await sendCard("source", action), false);
    assert.equal(await sendCard("side", action), true);
    await flush();
    assert.equal(mounted.input().props.modelText, "keep the draft");
    await mounted.send("ordinary reply");
    const posts = mounted.requests.filter(request => request.kind === "chat");
    assert.equal(posts.length, 3);
    assert.equal(posts[1].args[0], "side");
    assert.equal(posts[1].args[1].content, action.text);
    assert.deepEqual(posts[1].args[2].html_action, action);
    assert.equal(posts[1].args[2].model_id, "model-A");
    assert.equal(posts[2].args[2].html_action, undefined);
  } finally { mounted.dispose(); }
});

test("two normal sends retain model A/high/readonly and the original workspace despite later source changes", async () => {
  const captured = { ...prepared().overrides, model_id: "model-A" };
  const mounted = await mount({ captured });
  try {
    assert.equal(mounted.input().props.showModelSelect, true);
    assert.equal(mounted.input().props.showPermissionSelect, true);
    assert.equal(mounted.input().props.selectedModelId, "model-A");
    assert.equal(mounted.input().props.permissionMode, "readonly");
    await mounted.send("first ordinary message");
    mounted.props.captured.model_id = "model-B";
    mounted.props.captured.thinking = "off";
    mounted.props.captured.runtime_overrides.permission = { preset: "full_access" };
    mounted.props.captured.runtime_overrides.workspaces[0].path = "/changed-source";
    await mounted.send("second ordinary message");
    const posts = mounted.requests.filter(request => request.kind === "chat");
    assert.equal(posts.length, 2);
    for (const post of posts) assert.deepEqual(post.args[2], { model_id: "model-A", thinking: "high", runtime_overrides: {
      permission: { preset: "readonly" }, workspaces: [{ id: "workspace", device_id: "remote", path: "/source" }], active_workspace_id: "workspace" } });
    assert.equal(mounted.requests.filter(request => request.kind === "create").length, 1);
    mounted.input().emit("update:thinking", "off"); await flush();
    await mounted.send("thinking only");
    const last = mounted.requests.filter(request => request.kind === "chat")[2].args[2];
    assert.equal(last.model_id, "model-A"); assert.equal(last.thinking, "off");
    assert.deepEqual(last.runtime_overrides.permission, { preset: "readonly" });
  } finally { mounted.dispose(); }
});

test("side composer retires directory and Git entries while preserving its captured workspace and local model choices across navigation", async () => {
  const instanceId = `local-choices-${++instanceSequence}`;
  const workspaces = [{ id: "workspace", device_id: "remote", path: "/source" }, { id: "second", device_id: "remote-two", path: "/second" }];
  const captured = { ...prepared().overrides, runtime_overrides: {
    permission: { preset: "full_access" }, workspaces, active_workspace_id: "second",
  } };
  const first = await mount({ instanceId, captured });
  assert.equal(first.input().props.permissionMode, "full_access");
  assert.equal(first.input().props.currentWorkspace, "/second");
  assert.equal(first.input().props.currentDeviceId, "remote-two");
  assertRetiredWorkspaceEntries(first.root);
  first.input().emit("update:modelId", "model-B"); first.input().emit("update:thinking", "off"); first.input().emit("update:permission", "readonly");
  await flush();
  first.unmount(); await flush();
  assert.equal(first.requests.some(request => request.kind === "create"), false);
  const next = await mount({ instanceId, captured: { ...prepared().overrides, model_id: "model-A" } });
  try {
    assert.equal(next.input().props.selectedModelId, "model-B"); assert.equal(next.input().props.thinkingMode, "off");
    assert.equal(next.input().props.permissionMode, "readonly"); assert.equal(next.input().props.currentWorkspace, "/second");
    await next.send("send my local choices");
    assertRetiredWorkspaceEntries(next.root);
    assert.deepEqual(Vue.unref(next.timelines[0].reference), { deviceId: "remote-two", workspace: "/second" });
    // The retained controller still carries the first mount's deps, so its create lands in first.requests.
    const create = first.requests.find(request => request.kind === "create")!.args[0];
    assert.equal(create.side_chat_captured.model_id, "model-B"); assert.equal(create.side_chat_captured.thinking, "off");
    assert.deepEqual(create.side_chat_captured.runtime_overrides, { permission: { preset: "readonly" }, workspaces, active_workspace_id: "second" });
    await next.send("continue with local choices");
    const posts = first.requests.filter(request => request.kind === "chat");
    assert.equal(posts.length, 2); assert.deepEqual(posts[0].args[2], posts[1].args[2]);
    assert.deepEqual(posts[0].args[2].runtime_overrides, create.side_chat_captured.runtime_overrides);
  } finally { next.dispose(); }
});

test("a restored side uses its own model/permission/workspace snapshot and rejects an unknown permission key", async () => {
  const own = { model: { id: "model-A", name: "A", provider: "provider", thinking_level: "high" }, permission: { preset: "unknown-permission", name: null },
    workspace: { id: "own", cwd: "/own-side", spaces: [{ id: "own", device: "side-device", cwd: "/own-side" }] }, metadata: null, configRequestId: null, pendingConfigRequestId: null };
  const mounted = await mount({ bound: true, agent: own, captured: { ...prepared().overrides, model_id: "model-B" } });
  try {
    assert.equal(mounted.input().props.selectedModelId, "model-A"); assert.equal(mounted.input().props.currentWorkspace, "/own-side");
    await mounted.send("do not widen permissions");
    assert.equal(mounted.requests.some(request => request.kind === "chat"), false);
    assert.ok(mounted.messages.some(message => message.includes("权限模式")));
    mounted.timelines[0].agent.value = { ...own, permission: { preset: "readonly", name: null } }; await flush();
    await mounted.send("send with restored keys");
    const post = mounted.requests.find(request => request.kind === "chat")!.args;
    assert.equal(post[0], "side"); assert.equal(post[2].model_id, "model-A"); assert.equal(post[2].thinking, "high");
    assert.equal(post[2].runtime_overrides.permission.preset, "readonly");
    assert.equal(post[2].runtime_overrides.workspaces[0].path, "/own-side");
    assert.equal(mounted.requests.some(request => request.kind === "prepare"), false);
  } finally { mounted.dispose(); }
});

test("host closure cancels draft timers and unmount cannot resurrect a draft already cleared by the workbench", async t => {
  const timers = new Map<number, () => void>();
  let sequence = 0;
  t.mock.method(globalThis, "setTimeout", ((callback: () => void) => { const id = ++sequence; timers.set(id, callback); return id; }) as any);
  t.mock.method(globalThis, "clearTimeout", ((id: number) => { timers.delete(id); }) as any);
  const instanceId = `closed-draft-${++instanceSequence}`;
  const key = `side-chat:${instanceId}`;
  drafts.set(key, { activeId: instanceId, drafts: [{ id: instanceId, text: "saved draft", images: [] }] });
  const mounted = await mount({ instanceId, bound: true });
  await mounted.enter("unsaved edit");
  assert.ok(timers.size);
  notifySessionResourcesClosed(["source"], [], ["side"]);
  drafts.delete(key); // The parent clears persisted descriptor drafts after the server receipt.
  await flush();
  assert.equal(timers.size, 0);
  assert.equal(find(mounted.root, host => host.tag === "textarea"), undefined);
  assert.equal(await mounted.panel().beforeClose(), true);
  assert.deepEqual(mounted.confirmations, []);
  assert.deepEqual(mounted.draftDeletes, [], "server closure must not repeat the parent's durable cleanup");
  mounted.unmount();
  await flush();
  assert.deepEqual(mounted.draftWrites, []);
  assert.equal(drafts.has(key), false);
  assert.equal(mounted.requests.some(request => ["archive", "delete"].includes(request.kind)), false);
  lifecycle.forgetSideChat(instanceId);
});

test("mounted host closure blocks a late create, emits no binding and never saves a cleared draft on unmount", async () => {
  const create = deferred<any>();
  const instanceId = `closed-create-${++instanceSequence}`;
  const mounted = await mount({ instanceId, create: () => create.promise });
  await mounted.send("creating now");
  assert.equal(mounted.requests.filter(request => request.kind === "create").length, 1);
  notifySessionResourcesClosed(["source"]);
  drafts.delete(`side-chat:${instanceId}`);
  create.resolve({ id: "late-side", agent_id: "late-main" });
  await flush();
  assert.equal(mounted.requests.some(request => request.kind === "chat"), false);
  assert.equal(mounted.events.some(event => event.kind === "bound"), false);
  mounted.unmount();
  await flush();
  assert.equal(mounted.draftWrites.length, 0);
  assert.equal(drafts.has(`side-chat:${instanceId}`), false);
  assert.deepEqual(mounted.confirmations, []);
  lifecycle.forgetSideChat(instanceId);
});

test("manual close retains its closed controller after private storageRemove failure and retries only local cleanup", async t => {
  let fail = true;
  const removals: string[] = [];
  t.mock.method(appStorage, "removeItem", key => {
    removals.push(key);
    if (fail) throw new Error("canonical storageRemove failed");
  });
  const mounted = await mount({ bound: true, clearDraft: key => clearActualComposerDraftState(key, captureDraftScope()) });
  try {
    await mounted.enter("private draft");
    assert.equal(await mounted.panel().beforeClose(), false, "父层必须保留 descriptor 供本地清理重试");
    await flush();
    const retained = lifecycle.retainedSideChat(mounted.props.instanceId, () => { throw new Error("closed controller must stay retained"); });
    assert.equal(retained.state.phase, "closed");
    assert.equal(retained.state.serverClosed, false);
    assert.equal(find(mounted.root, host => host.tag === "textarea"), undefined, "服务端已删除后立即闭锁输入和写回");
    assert.equal(mounted.draftWrites.length, 0);
    assert.equal(removals.length, 1);
    fail = false;
    assert.equal(await mounted.panel().beforeClose(), true);
    assert.equal(removals.length, 2);
    assert.equal(mounted.confirmations.length, 1);
    assert.equal(mounted.requests.filter(request => request.kind === "archive").length, 1);
    assert.equal(mounted.requests.filter(request => request.kind === "delete").length, 1);
    assert.equal(mounted.draftDeletes.length, 2);
  } finally { mounted.dispose(); }
});

test("delete failure retains the archived panel and a subsequent close only retries deletion", async () => {
  let fail = true;
  const mounted = await mount({ bound: true, remove: async ids => fail
    ? { deleted: [], missing: [], failed: [{ id: ids[0], code: "DELETE_FAILED", message: "kept" }], engine_archive_failed: [] }
    : { deleted: ids, missing: [], failed: [], engine_archive_failed: [] } });
  try {
    assert.equal(await mounted.panel().beforeClose(), false);
    await flush();
    assert.match(text(mounted.root), /此侧聊已归档/);
    assert.equal(mounted.input().props.disabled, true);
    fail = false;
    assert.equal(await mounted.panel().beforeClose(), true);
    assert.equal(mounted.requests.filter(request => request.kind === "archive").length, 1);
    assert.equal(mounted.requests.filter(request => request.kind === "delete").length, 2);
    assert.match(mounted.confirmations[0], /永久删除/);
  } finally { mounted.dispose(); }
});
