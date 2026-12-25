/** 验证引擎实际位置、通用空间绑定和项目目录发送绑定各自的数据来源。 */
import assert from "node:assert/strict";
import test from "node:test";
import { activeAgentWorkspace, matchProjectWorkspace, primaryProjectWorkspaceBinding, projectWorkspaceBinding, reconcileAgentSpaces, retainAvailableWorkspaces, sameWorkspaceLocation, spacesToBindings } from "../src/utils/workspaceBinding.ts";

test("确认位置使用活动空间的设备声明与当前cwd，不从编号或目录清单猜位置", () => {
  assert.deepEqual(activeAgentWorkspace({ id: "named-space", cwd: "/active/changed", spaces: [
    { id: "other", cwd: "/other", device: "local" },
    { id: "named-space", cwd: "/configured/root", device: "remote" },
  ] }), { id: "named-space", device_id: "remote", path: "/active/changed" });
});

test("确认空间、设备声明或cwd未知时没有可请求的位置", () => {
  for (const value of [null, undefined,
    { id: "local", cwd: "/work", spaces: [] },
    { id: "space", cwd: "/work", spaces: [{ id: "space", cwd: "/work" }] },
    { id: "space", cwd: "", spaces: [{ id: "space", cwd: "/work", device: "local" }] },
  ]) assert.equal(activeAgentWorkspace(value), undefined);
});

test("空间清单逐项落成绑定：引擎给几个就有几个", () => {
  assert.deepEqual(
    spacesToBindings({
      id: "ws-b",
      cwd: "/work/b",
      spaces: [
        { id: "ws-a", cwd: "/work/a", device: "local", name: "网页" },
        { id: "ws-b", cwd: "/work/b", device: "remote" },
      ],
    }),
    [
      { id: "ws-a", device_id: "local", path: "/work/a", name: "网页" },
      { id: "ws-b", device_id: "remote", path: "/work/b" },
    ],
  );
});

test("设备引用悬空的条目丢掉：不猜一台设备把用户带走", () => {
  assert.deepEqual(
    spacesToBindings({
      id: "ws-b",
      cwd: "/work/b",
      spaces: [
        { id: "ws-a", cwd: "/work/a", device: "local" },
        { id: "ws-b", cwd: "/work/b" },
        { id: "ws-c", cwd: "", device: "local" },
      ],
    }),
    [{ id: "ws-a", device_id: "local", path: "/work/a" }],
  );
});

test("无可用设备声明返回空绑定，活动id和cwd不能补造设备或保留旧引擎兼容", () => {
  for (const state of [
    { id: "ws-b", cwd: "/unknown", spaces: [] },
    { id: "ws-b", cwd: "/unknown", spaces: [{ id: "ws-b", cwd: "/unknown" }] },
    { id: "remote", cwd: "/unknown", spaces: [{ id: "remote", cwd: "/unknown", device: "" }] },
    { id: "ws-b", cwd: "/unknown", spaces: [{ id: "ws-b", cwd: "", device: "remote" }] },
  ]) assert.deepEqual(spacesToBindings(state), []);
});

test("项目会话只投影引擎活动条目，用实时 cwd 而非声明根目录", () => {
  const spaces = [
    { id: "first", cwd: "/unrelated", device: "local" },
    { id: "active", cwd: "/project", device: "remote", name: "引擎目录" },
  ];
  assert.deepEqual(activeAgentWorkspace({ id: "active", cwd: "/project/src", spaces }), {
    id: "active", device_id: "remote", path: "/project/src", name: "引擎目录",
  });
  for (const [id, cwd] of [["", "/project"], ["missing", "/project"], ["active", ""]]) {
    assert.equal(activeAgentWorkspace({ id, cwd, spaces }), undefined);
  }
  assert.equal(activeAgentWorkspace({ id: "active", cwd: "/project", spaces: [spaces[0], { id: "active", cwd: "/project" }] }), undefined);
});

const registered = { id: "A", device_id: "remote", path: "/project", name: "项目根目录" };
const added = { id: "C", device_id: "local", path: "/new", name: "新增目录" };

test("发送使用项目最新主目录，且主目录不可用时次要目录不能顶替", () => {
  const previouslyPrimary = primaryProjectWorkspaceBinding(registered, [registered, added]);
  assert.equal(previouslyPrimary?.active_workspace_id, registered.id);

  const updated = primaryProjectWorkspaceBinding(added, [added, registered]);
  assert.deepEqual(updated, { active_workspace_id: added.id, workspaces: [added, registered] });
  assert.equal(primaryProjectWorkspaceBinding(added, [registered]), null);
  assert.equal(primaryProjectWorkspaceBinding(undefined, [registered]), null);
  assert.equal(retainAvailableWorkspaces(updated!, deviceId => deviceId !== added.device_id), null);
});

test("同一项目位置要求 ID、设备和路径一致，名称及路径尾部分隔符不影响匹配", () => {
  assert.equal(sameWorkspaceLocation(registered, { ...registered, path: "/project/", name: "改名" }), true);
  for (const other of [{ ...registered, id: "B" }, { ...registered, device_id: "local" }, { ...registered, path: "/moved" }]) {
    assert.equal(sameWorkspaceLocation(registered, other), false);
    assert.equal(projectWorkspaceBinding([added, registered], other), null);
  }
  assert.equal(sameWorkspaceLocation({ ...registered, path: "C:\\repo\\client\\" }, { ...registered, path: "C:/repo/client" }), true);
  assert.equal(projectWorkspaceBinding([added], registered), null);
  assert.equal(projectWorkspaceBinding([], registered), null);
  assert.equal(projectWorkspaceBinding([added, registered], undefined), null);
});

test("引擎进入子目录而声明的根不变时，发送仍携带最新项目完整清单", () => {
  const currentRoot = { ...registered, name: "当前项目名", sort_order: 1 };
  const active = { ...registered, path: "/project/src" };
  const list = [{ ...added, sort_order: 0 }, currentRoot];
  assert.equal(matchProjectWorkspace(list, active), undefined, "仅路径前缀不能证明根目录来自上次声明");
  assert.equal(matchProjectWorkspace(list, active, [registered]), currentRoot);
  assert.equal(matchProjectWorkspace(list, active, [{ ...registered, path: "/old-root" }]), undefined);
  assert.equal(matchProjectWorkspace(list, active, [{ ...registered, device_id: "local" }]), undefined);
  assert.equal(matchProjectWorkspace(list, registered, [{ ...registered, path: "/old-root" }]), undefined,
    "即使 cwd 恰好等于书签的新路径，之前声明的根发生变更仍须重选");
  assert.deepEqual(projectWorkspaceBinding(list, active, [registered]), {
    workspaces: [added, { ...registered, name: currentRoot.name }], active_workspace_id: "A",
  });
});

test("准备中的本机不阻塞选定的直连工作区，也不替换显式选定的本机目录", () => {
  const direct = { id: "direct", device_id: "fixed-ws", path: "/direct" };
  const workspaces = [added, direct];
  const available = (deviceId: string) => deviceId !== "local";
  assert.deepEqual(retainAvailableWorkspaces({ workspaces, active_workspace_id: direct.id }, available), {
    workspaces: [direct], active_workspace_id: direct.id,
  });
  assert.equal(retainAvailableWorkspaces({ workspaces, active_workspace_id: added.id }, available), null);
  assert.deepEqual(workspaces, [added, direct]);
});

const engineList = [
  { id: "ws-a", device_id: "local", path: "/work/a" },
  { id: "ws-b", device_id: "remote", path: "/work/b" },
];

test("本地没有待下发选择：完全跟随引擎快照", () => {
  assert.deepEqual(
    reconcileAgentSpaces({
      incoming: engineList,
      engineActiveId: "ws-a",
      localActiveId: "ws-a",
      localList: engineList,
      pending: false,
      expectedRequestId: null, observedRequestId: null,
    }),
    { list: engineList, activeId: "ws-a", pending: false },
  );
  // 清单按引擎更新：用户没动过的时候不保留本地那份。
  const shorter = [{ id: "ws-a", device_id: "local", path: "/work/a" }];
  assert.deepEqual(
    reconcileAgentSpaces({
      incoming: shorter,
      engineActiveId: "ws-a",
      localActiveId: "ws-a",
      localList: engineList,
      pending: false,
      expectedRequestId: null, observedRequestId: null,
    }),
    { list: shorter, activeId: "ws-a", pending: false },
  );
});

test("本地切了、还没下发：位置保留用户的，清单仍按引擎的", () => {
  // 用户刚从 ws-a 切到 ws-b，引擎还停在 ws-a——下一份快照不许把它弹回去。
  assert.deepEqual(
    reconcileAgentSpaces({
      incoming: engineList,
      engineActiveId: "ws-a",
      localActiveId: "ws-b",
      localList: engineList,
      pending: true,
      expectedRequestId: null, observedRequestId: null,
    }),
    { list: engineList, activeId: "ws-b", pending: true },
  );
});

test("引擎明确回报所提交的配置请求：待下发标记清掉", () => {
  assert.deepEqual(
    reconcileAgentSpaces({
      incoming: engineList,
      engineActiveId: "ws-b",
      localActiveId: "ws-b",
      localList: engineList,
      pending: true,
      expectedRequestId: "submitted", observedRequestId: "submitted",
    }),
    { list: engineList, activeId: "ws-b", pending: false },
  );
});

test("本地选的目录引擎清单里还没有：补一条，否则会被清单首项顶掉", () => {
  const justPicked = { id: "ws-new", device_id: "local", path: "/work/new" };
  const reconciled = reconcileAgentSpaces({
    incoming: engineList,
    engineActiveId: "ws-a",
    localActiveId: "ws-new",
    localList: [...engineList, justPicked],
    pending: true,
    expectedRequestId: null, observedRequestId: null,
  });
  assert.deepEqual(reconciled, {
    list: [...engineList, justPicked],
    activeId: "ws-new",
    pending: true,
  });
});

test("用户清空成会话独立工作区：快照不把旧空间填回来", () => {
  assert.deepEqual(
    reconcileAgentSpaces({
      incoming: engineList,
      engineActiveId: "ws-a",
      localActiveId: "",
      localList: [],
      pending: true,
      expectedRequestId: null, observedRequestId: null,
    }),
    { list: [], activeId: "", pending: true },
  );
});

test("未发送选择不能被工具同值确认，只有明确配置request_id能清pending", () => {
  const incoming = [{ id: "B", device_id: "local", path: "/B" }, { id: "C", device_id: "local", path: "/C" }];
  const base = { incoming, engineActiveId: "B", localActiveId: "B", localList: incoming, pending: true };
  assert.equal(reconcileAgentSpaces({ ...base, expectedRequestId: null, observedRequestId: "old" } as never).pending, true);
  assert.equal(reconcileAgentSpaces({ ...base, expectedRequestId: "send-B", observedRequestId: "old" } as never).pending, true);
  const confirmed = reconcileAgentSpaces({ ...base, engineActiveId: "C", expectedRequestId: "send-B", observedRequestId: "send-B" } as never);
  assert.equal(confirmed.pending, false);
  assert.equal(confirmed.activeId, "C");
  const newer = reconcileAgentSpaces({ ...base, localActiveId: "C", expectedRequestId: null, observedRequestId: "send-B" } as never);
  assert.equal(newer.pending, true);
  assert.equal(newer.activeId, "C");
});


test("待确认绑定的设备/路径/完整清单不被工具快照覆盖", () => {
  const local = [{ id: "B", device_id: "remote", path: "/chosen-B" }, { id: "Z", device_id: "local", path: "/chosen-Z" }];
  const result = reconcileAgentSpaces({ incoming: [{ id: "B", device_id: "local", path: "/different-B" }], engineActiveId: "B", localActiveId: "B", localList: local, pending: true, expectedRequestId: null, observedRequestId: "tool" });
  assert.deepEqual(result.list, local);
  assert.equal(result.pending, true);
});
