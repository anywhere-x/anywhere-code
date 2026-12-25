import assert from "node:assert/strict";
import test from "node:test";
import { compatibleWorkspaceDevices, defaultWorkspaceDevice, filterProjectWorkspaces, isStandaloneWorkspace, newSessionWorkspaceSelection } from "../src/utils/workspaceSelection";
import { resolveWsDeviceConnection } from "../src/utils/productDevice";
import { createEngineConnectionFixture } from "./fixtures/engineContext";
import { createSendIntents } from "../src/composables/sendIntent";
import { adoptUserScope } from "../src/utils/userScope";

const devices = [
  { device_id: "disabled", enabled: false, type: "http" },
  { device_id: "local", enabled: true, type: "local" },
  { device_id: "unsupported", enabled: true, type: "custom" },
  { device_id: "ssh", enabled: true, type: "ssh" },
  { device_id: "offline", enabled: true, type: "http" },
  { device_id: "remote", enabled: true, type: "http" },
];
const owner = "workspace-owner";
const localEngine = createEngineConnectionFixture(owner);
const cloud = { ...localEngine, connection_id: "cloud", kind: "manual_remote" as const,
  endpoint: "https://cloud.invalid/prefix", local_device_allowed: false, configuration_sharing_allowed: true };
const other = { ...cloud, connection_id: "other", product_id: "another-product" };
const enc = { engine_url: "https://CLOUD.invalid:443/prefix///", product_id: cloud.product_id };
const ws = { device_id: "cloud-ws", type: "ws", enabled: true, ws: enc };
const ids = (items: { device_id: string }[]) => items.map(item => item.device_id);

test("新会话按目录顺序筛出真实兼容设备，本机开关不影响 HTTP 或真实 WS", () => {
  const catalog = [...devices, ws];
  const connections = [localEngine, cloud, other];
  const builtin = compatibleWorkspaceDevices(catalog, localEngine, connections);
  const remote = compatibleWorkspaceDevices(catalog, cloud, connections);
  assert.deepEqual(ids(builtin), ["local", "offline", "remote"]);
  assert.deepEqual(ids(remote), ["offline", "remote", "cloud-ws"]);
  const available = (id: string) => id === "local" || id === "remote";
  assert.equal(defaultWorkspaceDevice("", builtin, available), "local");
  assert.equal(defaultWorkspaceDevice("", remote, available), "remote");
  assert.equal(defaultWorkspaceDevice("", remote, () => false), "");
  assert.equal(defaultWorkspaceDevice("", [], available), "");
  assert.deepEqual(compatibleWorkspaceDevices(catalog, null, connections), []);
  assert.deepEqual(ids(compatibleWorkspaceDevices(catalog, { ...cloud, local_device_allowed: true }, connections)),
    ["local", "offline", "remote", "cloud-ws"]);
  assert.deepEqual(ids(compatibleWorkspaceDevices(catalog, { ...cloud, local_device_allowed: true, configuration_sharing_allowed: false }, connections)),
    ["local", "offline", "remote", "cloud-ws"]);
});

test("混合项目保留顺序和管理清单，发送仅投影当前引擎的有效路径", () => {
  const mixed = [
    { id: "local", device_id: "local", path: "/local" }, { id: "ws", device_id: "cloud-ws", path: "/cloud" },
    { id: "http", device_id: "remote", path: "/http" }, { id: "bad", device_id: "remote", path: "  " },
    { id: "gone", device_id: "missing", path: "/deleted" },
  ];
  const catalog = [...devices, ws];
  const connections = [localEngine, cloud, other];
  assert.deepEqual(filterProjectWorkspaces(mixed, compatibleWorkspaceDevices(catalog, cloud, connections)), [mixed[1], mixed[2]]);
  assert.deepEqual(filterProjectWorkspaces(mixed, compatibleWorkspaceDevices(catalog, other, connections)), [mixed[2]]);
  assert.deepEqual(filterProjectWorkspaces(mixed, compatibleWorkspaceDevices(catalog, localEngine, connections)), [mixed[0], mixed[2]]);
  assert.equal(mixed.length, 5);
});

test("WS 来源以规范地址及产品唯一匹配，不从缺失、模糊或其他账号的记录猜测引擎", () => {
  assert.equal(resolveWsDeviceConnection(enc, [localEngine, cloud, other], owner)?.connection_id, "cloud");
  assert.equal(resolveWsDeviceConnection(enc, [other], owner), undefined);
  assert.equal(resolveWsDeviceConnection(enc, [cloud], "another-owner"), undefined);
  assert.equal(resolveWsDeviceConnection({ ...enc, engine_url: `${enc.engine_url}?query=1` }, [cloud], owner), undefined);
  const duplicate = { ...cloud, connection_id: "duplicate" };
  assert.equal(resolveWsDeviceConnection(enc, [cloud, duplicate], owner), undefined);
  assert.deepEqual(compatibleWorkspaceDevices([ws], cloud, [cloud, duplicate]), []);
});

test("设备状态变化不自动替换已选设备", () => {
  assert.equal(defaultWorkspaceDevice("remote", devices.toReversed(), () => false), "remote");
});
test("无项目按产品项目身份识别，创建只携带明确设备选择，不带分配目录或空绑定", () => {
  assert.equal(isStandaloneWorkspace({ project_id: null, project_path: null }), true);
  assert.equal(isStandaloneWorkspace({ project_id: "project", project_path: null }), false);
  assert.equal(isStandaloneWorkspace({ project_path: "/legacy/project" }), false);
  const allocated = { workspaces: [{ id: "ws-random", device_id: "remote", path: "/data/workspaces/ws-random" }], active_workspace_id: "ws-random" };
  assert.deepEqual(newSessionWorkspaceSelection({ deviceId: "remote", projectId: null, projectPath: "", binding: allocated }), { standalone_device_id: "remote" });
  assert.deepEqual(newSessionWorkspaceSelection({ deviceId: "remote", projectId: "project", projectPath: "", binding: allocated }), { project_id: "project", ...allocated });
});

test("独立首发捕获设备及创建绑定，创建回包丢失/消息失败重试复用同一身份且不带空工作区覆盖", async () => {
  adoptUserScope("workspace-send-owner");
  let nextId = 0, failCreate = true, failChat = true;
  const creates: any[] = [], chats: any[] = [];
  const binding = { workspaces: [{ id: "ws-allocated", device_id: "remote", path: "/data/workspaces/ws-allocated" }], active_workspace_id: "ws-allocated" };
  const queue = createSendIntents({ requestId: () => `workspace-request-${++nextId}`, images: async () => [],
    create: async input => { creates.push(input); if (failCreate) throw new Error("create response lost"); return { id: "session", ...binding }; },
    chat: async (...args) => { chats.push(args); if (failChat) throw new Error("chat response lost"); return { status: "already_delivered" }; },
  });
  const source = { sessionId: null, sourceText: "draft", content: "draft", images: [], selectionVersion: 1, workspaceChoiceVersion: 1,
    create: { standalone_device_id: "remote" }, overrides: { runtime_overrides: { permission: { preset: "workspace_default" } } } };
  const intent = queue.capture("home", 1, source);
  await assert.rejects(queue.send(intent), /create response lost/);
  source.create.standalone_device_id = "local";
  failCreate = false;
  await assert.rejects(queue.send(queue.capture("home", 1, source)), /chat response lost/);
  failChat = false;
  await queue.send(intent);
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[0], creates[1]);
  assert.equal(creates[1].standalone_device_id, "remote");
  assert.equal(chats[0][0], "session");
  assert.deepEqual(chats[0], chats[1]);
  assert.equal(chats[1][2].runtime_overrides.workspaces, undefined);
  assert.deepEqual(intent.createdWorkspaceBinding, binding);
  const changed = queue.capture("home", 2, source);
  assert.notEqual(changed.createRequestId, intent.createRequestId);
  assert.equal(changed.snapshot.create?.standalone_device_id, "local");
});

test("旧账号创建响应不会进入新账号的首条消息或工作区绑定", async () => {
  adoptUserScope("workspace-old-owner");
  let release!: (value: { id: string }) => void;
  let chats = 0;
  const queue = createSendIntents({ requestId: () => "scope-request", images: async () => [],
    create: () => new Promise(resolve => { release = resolve; }),
    chat: async () => { chats++; return { status: "delivered" }; },
  });
  const intent = queue.capture("home", 1, { sessionId: null, sourceText: "draft", content: "draft", images: [], selectionVersion: 1, workspaceChoiceVersion: 1, create: { standalone_device_id: "remote" }, overrides: {} });
  const pending = queue.send(intent);
  adoptUserScope("workspace-new-owner");
  release({ id: "old-session" });
  await assert.rejects(pending);
  assert.equal(chats, 0);
  assert.equal(intent.sessionId, null);
  assert.equal(intent.createdWorkspaceBinding, undefined);
});
