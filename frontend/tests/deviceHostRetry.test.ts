import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as api from "../src/api";
import * as engines from "../src/services/engineSelection";
import * as deviceHost from "../src/services/deviceHostSelection";
import * as sendIntent from "../src/composables/sendIntent";
import * as workspaceSelection from "../src/utils/workspaceSelection";
import * as workspaceBinding from "../src/utils/workspaceBinding";
import { engineNamespaceKey } from "../src/utils/engineConnections";
import * as deviceCache from "../src/caches/devices";
import * as users from "../src/utils/userScope";
import * as locale from "../src/composables/useLocale";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";
const require=createRequire(import.meta.url);
const {parse,compileScript}=require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const {transformSync}=require("esbuild") as typeof import("esbuild");
type Host={tag:string;text:string;children:Host[];parent:Host|null;props:Record<string,unknown>};
const host=(tag=""):Host=>({tag,text:"",children:[],parent:null,props:{}});
const renderer=Vue.createRenderer<Host,Host>({createElement:host,createText:text=>({...host(),text}),createComment:()=>host(),setText:(node,text)=>{node.text=text;},setElementText:(node,text)=>{node.text=text;},patchProp:(node,key,_old,value)=>{node.props[key]=value;},insert(node,parent,anchor){if(node.parent)node.parent.children.splice(node.parent.children.indexOf(node),1);node.parent=parent;const index=anchor?parent.children.indexOf(anchor):-1;parent.children.splice(index<0?parent.children.length:index,0,node);},remove(node){if(node.parent)node.parent.children.splice(node.parent.children.indexOf(node),1);},parentNode:node=>node.parent,nextSibling:node=>node.parent?.children[node.parent.children.indexOf(node)+1]??null});
const all=(node:Host):Host[]=>[node,...node.children.flatMap(all)];
const text=(node:Host):string=>node.text+node.children.map(text).join("");
async function flush(){for(let i=0;i<15;i++){await Promise.resolve();await Vue.nextTick();}}
const minted: string[] = [];
const workspaceRendered: string[] = [];
function home(warnings: string[], choice: "local" | "http" | "https" | "ws" = "local", mixedProject: false | "direct-main" | "local-main" = false, restoreExpanded = false): Vue.Component {
 const empty = Vue.defineComponent({ setup: () => () => null });
 const chatInput = Vue.defineComponent({
  emits: ["send"],
  setup(_, { emit }) { return () => Vue.h("button", { onClick: () => emit("send", "fixture first message") }, "Send fixture"); },
 });
 const device = choice === "local" ? { device_id: "local", type: "local" }
  : choice === "ws" ? { device_id: "independent-ws", type: "ws" }
  : { device_id: `independent-${choice}`, type: "http", base_url: `${choice}://device.invalid:24321` };
 const primary = mixedProject === "local-main" ? { id: "main", device_id: "local", path: "/fixture/local" }
  : { id: "main", device_id: device.device_id, path: "/fixture/direct" };
 const secondary = mixedProject === "local-main" ? { id: "extra", device_id: device.device_id, path: "/fixture/direct" }
  : { id: "extra", device_id: "local", path: "/fixture/local" };
 const binding = mixedProject ? { active_workspace_id: primary.id, workspaces: [primary, secondary] } : null;
 const store = {
  resetDeviceBindingForHome() {}, loadDevices: async () => {}, restoreLastProjectForHome: async () => {},
  currentDeviceId: primary.device_id, standaloneDeviceId: device.device_id, currentWorkspace: binding ? primary.path : "", workspaceChoiceVersion: 0,
  isSessionIndependent: !binding, currentProjectId: binding ? "mixed-project" : null, currentProjectPath: "", currentWorkspaceBinding: binding,
  standaloneDeviceOptions: binding ? [device, { device_id: "local", type: "local" }, { device_id: "legacy-ssh", type: "ssh" }] : [device],
  currentSessionId: null,
  selectSession() {}, markWorkspaceSubmitted() {},
 };
 const model = { selectedModelId: Vue.ref("fixture-model"), permissionMode: Vue.ref(""), thinkingMode: Vue.ref("off"), thinkingOptions: Vue.ref([]), handleModelSwitch() {}, handleThinkingChange() {} };
 const modules: Record<string, unknown> = {
  vue: Vue, "../api": api, "../services/engineSelection": engines, "../services/deviceHostSelection": deviceHost,
  "../utils/userScope": users, "../composables/useLocale": locale, "../stores/app": { useAppStore: () => store },
  "../icons/element": { WarningFilled: Vue.defineComponent(() => () => null) },
  "element-plus/es/components/index.mjs": { ElMessage: { error() {}, warning: (message: string) => warnings.push(message), info() {} } },
  "../utils/editorParser": { parseEditorContent: (input: string) => ({ bodyText: input, content: [] }) },
  "../utils/persistedSelection": { loadPersistedSelection: () => ({}), savePersistedSelection() {} },
  "../utils/permissionGroup": { normalizePermissionGroupId: () => "", permissionForGroup: () => ({}) },
  "../composables/useModelSelection": { useModelSelection: () => model }, "../composables/sendIntent": sendIntent,
  "../types/userImages": { storedImagesToRequest: async () => [] },
  "../caches/resources": { sessionsCache: { get: async () => [{ id: "fixture-session" }] }, availableModelsCache: { items: Vue.ref([{ id: "fixture-model" }]), get: async () => [] } },
  "../composables/useSessionStatus": { refreshSessionStatus() {} },
  "../composables/usePendingUserImages": { imageLimitHint: () => "", usePendingUserImages: () => ({ images: Vue.ref([]), addFiles: async () => ({}), addAnnotation: () => {}, remove() {}, clear() {}, replace() {}, snapshot: () => [] }) },
  "../utils/workspaceSelection": workspaceSelection, "../utils/workspaceBinding": workspaceBinding, "../caches/devices": deviceCache,
  "../router": { navigateSettingsTab() {} }, "../utils/useDraftCache": { migrateDraft: () => null, clearDraft() {}, captureDraftScope: () => null },
  "../utils/composerDraftCache": { loadComposerDraftState: async () => null, saveComposerDraftState: async () => true, clearComposerDraftState() {} },
  "../utils/homeDraftSlot": { homeWorkspaceKey: () => "unbound", ensureHomeDraftSlot: () => { if (restoreExpanded) minted.push("fixture-draft"); return restoreExpanded ? "fixture-draft" : undefined; }, clearHomeDraftSlot() {} },
  "../composables/useWorkbenchPanels": { useWorkbenchPanels: () => ({ panels: Vue.ref([]), activeId: Vue.ref(""), scope: Vue.ref(null), open() {}, close() {}, move() {}, title() {}, rename() {}, location() {}, cancelRestore() {} }) },
  "../composables/useEmbeddedBrowser": { browserTabsForSession: () => [], createBrowserTab: async () => null, closeBrowserTab: async () => {} },
  "../caches/browserSettings": { browserEnabled: Vue.ref(false) },
  "../utils/windowEnv": { isDesktopEnv: false },
  "../composables/useSessionBus": { provideSessionBus: () => ({ on() {}, emit() {} }), SESSION_BUS_EVENTS: { browserAnnotationCreated: "browser-annotation-created", browserAnnotationResult: "browser-annotation-result" } },
  "../types/browserAnnotations": {}, "../utils/browserAnnotations": { annotationFromInput: () => ({}) },
  "../components/workspace/SideDock.vue": Vue.defineComponent(() => () => null),
  "../components/workspace/WorkbenchLauncher.vue": Vue.defineComponent(() => () => null),
  "../components/workspace/WorkspacePanel.vue": Vue.defineComponent(() => () => null),
  "../components/workspace/BrowserPanel.vue": Vue.defineComponent(() => () => null),
  "../utils/engineConnections": { engineNamespaceKey },
  "../utils/engineErrorMessage": { engineErrorMessageKey: () => "" },
 };
 const { descriptor } = parse(readFileSync(new URL("../src/views/HomeView.vue", import.meta.url), "utf8"));
 const code = transformSync(compileScript(descriptor, { id: "device-retry-home", inlineTemplate: true }).content, { loader: "ts", format: "cjs" }).code;
 const module = { exports: {} as { default: Vue.Component } };
 new Function("require", "module", "exports", code)((name: string) => {
  if (name.endsWith("/ChatInput.vue")) return chatInput;
  if (name.endsWith("/ComposerStatusBar.vue")) return Vue.defineComponent({
   setup: (_, { slots }) => () => Vue.h("div", [slots.default?.(), slots.end?.()]),
  });
  // HomeView wraps its content in the splitter; this suite resolves every other .vue to an empty component,
  // which would swallow the slots, so the splitter is stubbed to render both named slots.
  // Like the real splitter, a stored "expanded" state is pushed straight into the collapsed-id list on mount,
  // bypassing the view's computed setter.
  if (name.endsWith("/SplitPane.vue")) return Vue.defineComponent({
   props: ["collapsed"], emits: ["update:collapsed"],
   setup(props, { slots, emit }) {
    if (restoreExpanded) Vue.onMounted(() => emit("update:collapsed", []));
    // Record what the workspace slot produced: a comment (v-if false) or the dock component vnode.
    return () => Vue.h("div", { class: "split-pane" }, { default: () => {
     const workspace = slots.workspace?.() ?? [];
     if (restoreExpanded) workspaceRendered.push(typeof (workspace[0] as { type?: unknown } | undefined)?.type === "symbol" ? "comment" : "component");
     return [slots.home?.(), ...workspace];
    } });
   },
  });
  if (name.endsWith(".vue")) return empty;
  assert.ok(name in modules, `Unexpected Home dependency ${name}`);
  return modules[name];
 }, module, module.exports);
 return module.exports.default;
}
test("real Home reasserts local access before observing status and sends direct devices independently", async t => {
 // The notice detail lives in a hover popover that teleports to <body> in the real app;
 // render it inline here so the host renderer can assert the visible copy and retry action.
 const popover = Vue.defineComponent({
  setup: (_, { slots }) => () => Vue.h("div", [slots.reference?.(), slots.default?.()]),
 });
 const originals = new Map(["window", "localStorage", "sessionStorage"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
 const values = new Map<string, string>();
 const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
 Object.defineProperty(globalThis, "window", { configurable: true, value: { addEventListener() {}, removeEventListener() {}, location: { origin: "http://fixture.invalid" } } });
 Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
 Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
 const originalFetch = globalThis.fetch;
 const requests: Array<{ input: Record<string, string>; signal: AbortSignal; stream: ReadableStreamDefaultController<Uint8Array> }> = [];
 const sessionCalls: Array<{ path: string; input: Record<string, unknown> }> = [];
 const grants: Array<{ path: string; input: Record<string, unknown>; resolve(response: Response): void }> = [];
 globalThis.fetch = async (url, init) => {
  const path = String(url);
  assert.equal(init?.method, "POST");
  const input = JSON.parse(String(init?.body));
  if (path === "/api/devices/status") {
   return Response.json({ engine_reachable: true, devices: [
    { device_id: "local", type: "local", online: null, local_capability: { state: "enabled", product_available: true } },
    { device_id: "independent-http", type: "http", online: true },
    { device_id: "independent-https", type: "http", online: true },
    { device_id: "independent-ws", type: "ws", online: true },
   ] });
  }
  if (/^\/api\/engine-connections\/[^/]+\/local-device$/.test(path)) {
   return new Promise<Response>(resolve => grants.push({ path, input, resolve }));
  }
  if (path === "/api/sessions/create" || path === "/api/sessions/chat") {
   sessionCalls.push({ path, input });
   return Response.json(path.endsWith("create") ? { id: "fixture-session" } : { status: "delivered" });
  }
  assert.equal(path, "/api/engine-connections/device-host/selection");
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let ended = false;
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; }, cancel() { ended = true; } });
  const signal = init!.signal as AbortSignal;
  signal.addEventListener("abort", () => { if (!ended) { ended = true; stream.close(); } }, { once: true });
  requests.push({ input, signal, stream });
  return new Response(body, { headers: { "Content-Type": "application/x-ndjson" } });
 };
 let app: ReturnType<typeof renderer.createApp> | undefined;
 t.after(() => {
  app?.unmount(); users.clearUserScope(); globalThis.fetch = originalFetch;
  for (const [key, descriptor] of originals) {
   if (descriptor) Object.defineProperty(globalThis, key, descriptor);
   else Reflect.deleteProperty(globalThis, key);
  }
 });
 users.adoptUserScope("retry-owner");
 const directory = engines.ensureEngineDirectory();
 const connection = (id: string, revision = "1", kind: EngineConnectionDTO["kind"] = "manual_remote"): EngineConnectionDTO => ({
  owner_user_id: "retry-owner", connection_id: id, product_id: "p", kind, endpoint: `https://${id}.invalid`, name: id,
  connection_revision: revision, product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true,
  configuration_sharing_allowed: true, local_device_allowed: true, created_at: "", updated_at: "",
 });
 const push = async (index: number, frame: import("../../contracts/device-host-selection").DeviceHostSelectionFrame) => {
  requests[index].stream.enqueue(new TextEncoder().encode(JSON.stringify(frame) + "\n"));
  await flush();
 };
 engines.leaveEngineSession(true);
 directory.acceptConnection(connection("a"));
 directory.acceptConnection(connection("b"));
 directory.acceptConnection(connection("builtin", "1", "builtin_local"));
 directory.select("a"); await flush();
 assert.equal(requests.length, 1);
 assert.equal(requests[0].input.connection_id, "a");
 assert.deepEqual(grants, [], "viewing a connection opens only a read-only status stream");
 assert.deepEqual(deviceCache.currentEngineDeviceTransport("local"), { kind: "websocket", state: "connecting" });
 assert.equal(deviceCache.isEngineDeviceUnavailable("local"), true);
 const warnings: string[] = [];
 const root = host("root");
 async function mount(choice?: "local" | "http" | "https" | "ws", mixedProject: false | "direct-main" | "local-main" = false) {
  app?.unmount();
  app = renderer.createApp(home(warnings, choice, mixedProject));
  app.component("el-button", Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("button", slots.default?.()) }));
  app.component("el-popover", popover);
  app.mount(root); await flush();
 }
 const button = (label: string) => all(root).find(node => node.tag === "button" && text(node) === label);
 const click = (label: string) => {
  const target = button(label); assert.ok(target, `button ${label} is visible`);
  (target.props.onClick as () => void)();
 };
 await mount();
 click("Send fixture"); await flush();
 assert.equal(warnings.at(-1), locale.t("engines.error.deviceConnecting"));
 assert.deepEqual(sessionCalls, []);
 await push(0, { state: "error", code: "CREDENTIAL_INVALID", retryable: false });
 assert.equal(engines.deviceHostState.value.state, "error");
 assert.ok(text(root).includes(locale.t("engines.error.deviceHostRejected")));
 const retry = locale.t("common.retry");
 click(retry); click(retry); await flush();
 assert.deepEqual(grants.map(({ path, input }) => ({ path, input })), [
  { path: "/api/engine-connections/a/local-device", input: { expected_revision: "1", allow: true } },
 ]);
 assert.equal(requests.length, 1, "no new status observer before the write receipt");
 grants[0].resolve(Response.json(connection("a", "2"))); await flush();
 assert.equal(requests.length, 2);
 assert.equal(requests[1].input.connection_id, "a");
 assert.equal(requests[1].input.selection_revision, "2");
 assert.equal(requests[0].signal.aborted, true);
 click("Send fixture"); await flush();
 assert.deepEqual(sessionCalls, [], "the write receipt does not prove the device is ready");
 await push(1, { state: "ready" });
 assert.equal(deviceCache.isEngineDeviceUnavailable("local"), false);
 click("Send fixture"); await flush();
 assert.deepEqual(sessionCalls.map(call => call.path), ["/api/sessions/create", "/api/sessions/chat"]);
 assert.equal(sessionCalls[0].input.standalone_device_id, "local");
 assert.equal(sessionCalls[0].input.connection_id, "a");
 directory.select("builtin"); await flush();
 assert.equal(engines.deviceHostState.value.state, "idle");
 assert.equal(deviceCache.currentEngineDeviceTransport("local"), undefined);
 assert.equal(deviceCache.isEngineDeviceUnavailable("local"), false);
 assert.equal(requests[1].signal.aborted, true);
 assert.equal(requests.length, 2);
 directory.select("b"); await flush();
 assert.equal(requests.length, 3);
 assert.equal(requests[2].input.connection_id, "b");
 await push(2, { state: "error", code: "ENGINE_DEVICE_HOST_SCOPE_REQUIRED", retryable: false });
 assert.ok(text(root).includes(locale.t("engines.error.deviceHostScope")));
 directory.acceptConnection(connection("b", "2")); await flush();
 assert.equal(requests.length, 4);
 await push(3, { state: "error", code: "PRODUCT_DB_SCHEMA_MISMATCH", retryable: false });
 const databaseIssue = locale.t("engines.error.deviceHostDatabase");
 assert.ok(text(root).includes(databaseIssue));
 assert.equal(button(retry), undefined);
 click("Send fixture"); await flush();
 assert.equal(warnings.at(-1), databaseIssue);
 assert.equal(sessionCalls.length, 2);
 await mount("http", "local-main");
 const unavailableMain = locale.t("chat.deviceBar.primaryDirectoryUnavailable");
 assert.ok(text(root).includes(unavailableMain));
 click("Send fixture"); await flush();
 assert.equal(warnings.at(-1), unavailableMain);
 assert.equal(sessionCalls.length, 2, "an available secondary cannot create a session for an unavailable main directory");
 const warningCount = warnings.length;
 for (const choice of ["http", "https", "ws"] as const) {
  const deviceId = `independent-${choice}`;
  assert.equal(deviceCache.currentEngineDeviceTransport(deviceId), undefined);
  assert.equal(deviceCache.isEngineDeviceUnavailable(deviceId), false);
  for (const mixedProject of [false, "direct-main"] as const) {
   await mount(choice, mixedProject);
   assert.equal(button(retry), undefined);
   const before = sessionCalls.length;
   click("Send fixture"); await flush();
   const [create, chat] = sessionCalls.slice(before);
   assert.deepEqual(sessionCalls.slice(before).map(call => call.path), ["/api/sessions/create", "/api/sessions/chat"]);
   assert.equal(create.input.connection_id, "b");
   if (mixedProject) {
    const active = [{ id: "main", device_id: deviceId, path: "/fixture/direct" }];
    assert.equal(create.input.project_id, "mixed-project");
    for (const call of [create, chat]) {
     assert.deepEqual(call.input.workspaces, active);
     assert.equal(call.input.active_workspace_id, "main");
     assert.equal(call.input.standalone_device_id, undefined);
    }
   } else {
    assert.equal(create.input.standalone_device_id, deviceId);
   }
  }
 }
 assert.equal(warnings.length, warningCount);
 await mount();
 directory.acceptConnection(connection("b", "3")); await flush();
 await push(4, { state: "error", code: "CREDENTIAL_INVALID", retryable: false });
 click(retry); await flush();
 assert.equal(grants[1].path, "/api/engine-connections/b/local-device");
 users.adoptUserScope("other-owner"); await flush();
 grants[1].resolve(Response.json(connection("b", "4"))); await flush();
 assert.equal(requests.length, 5, "late receipt from the previous account cannot resume observation");
 assert.equal(requests[4].signal.aborted, true);
});

test("a Home dock restored as expanded by the splitter owns its draft identity, so the pane never stays blank", async t => {
 const originals = new Map(["window", "localStorage", "sessionStorage"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
 const values = new Map<string, string>();
 const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
 Object.defineProperty(globalThis, "window", { configurable: true, value: { addEventListener() {}, removeEventListener() {}, location: { origin: "http://fixture.invalid" } } });
 Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
 Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
 const originalFetch = globalThis.fetch;
 globalThis.fetch = async () => Response.json({ engine_reachable: true, devices: [] });
 let app: ReturnType<typeof renderer.createApp> | undefined;
 t.after(() => {
  app?.unmount(); users.clearUserScope(); globalThis.fetch = originalFetch;
  for (const [key, descriptor] of originals) {
   if (descriptor) Object.defineProperty(globalThis, key, descriptor);
   else Reflect.deleteProperty(globalThis, key);
  }
 });
 users.adoptUserScope("expanded-owner");
 // The dock scope is keyed by the engine namespace, exactly as in the app: select a connection first.
 const directory = engines.ensureEngineDirectory();
 directory.acceptConnection({
  owner_user_id: "expanded-owner", connection_id: "c", product_id: "p", kind: "builtin_local", endpoint: "", name: "c",
  connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true,
  configuration_sharing_allowed: true, local_device_allowed: true, created_at: "", updated_at: "",
 } as EngineConnectionDTO);
 engines.leaveEngineSession(true); directory.select("c"); await flush();
 const root = host("root");
 app = renderer.createApp(home([], "local", false, true));
 app.component("el-button", Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("button", slots.default?.()) }));
 app.component("el-popover", Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("div", [slots.reference?.(), slots.default?.()]) }));
 app.mount(root); await flush();
 // The splitter reported "expanded" without going through the view's setter: the dock must still be mounted,
 // which proves the draft identity was minted rather than left null behind an empty 360px pane.
 const toggle = all(root).find(node => String(node.props.class ?? "").includes("workspace-fixed-toggle"));
 assert.ok(toggle && !String(toggle!.props.class).includes("is-collapsed"), "splitter restored the dock as expanded");
 assert.deepEqual(minted, ["fixture-draft"], "the restored expansion minted the draft identity");
 // Before the restore the dock is a v-if comment; once the identity is minted the same slot renders the dock.
 assert.equal(workspaceRendered[0], "comment", "dock is absent before the identity exists");
 assert.ok(workspaceRendered.includes("component"), `dock is rendered after the restore (trace=${JSON.stringify(workspaceRendered)})`);
});
