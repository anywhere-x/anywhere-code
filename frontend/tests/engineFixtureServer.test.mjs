import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

async function withFixture(run) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./engineConnections.fixture-server.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    const origin = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Fixture startup timed out")), 5000);
      child.once("error", error => { clearTimeout(timeout); reject(error); });
      child.once("exit", code => { clearTimeout(timeout); reject(new Error(`Fixture exited during startup: ${code}`)); });
      let output = "";
      child.stdout.on("data", chunk => {
        output += String(chunk); const match = output.match(/ENGINE_FIXTURE_URL=(http:\/\/127\.0\.0\.1:\d+)/);
        if (match) { clearTimeout(timeout); resolve(match[1]); }
      });
    });
    assert.ok(![9001, 9002].includes(Number(new URL(origin).port)));
    const json = (path, input, { method = input === undefined ? "GET" : "POST", headers = {}, signal } = {}) => fetch(`${origin}${path}`, {
      method, signal,
      headers: { ...(input === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    await run(json);
  } finally {
    const exited = once(child, "exit"); child.kill("SIGTERM"); await exited;
  }
}

test("browser fixture uses an ephemeral isolated port, serves terminal DTO and rejects unsupported identity without exporting keys", () => withFixture(async json => {
    const terminals = await json("/api/terminals/list?session_id=a-history");
    assert.equal(terminals.status, 200); assert.deepEqual(await terminals.json(), { terminals: [] });
    const directory = await (await json("/api/engine-connections")).json();
    const page = await (await json("/api/sessions?limit=1&offset=1&connection_id=remote-a")).json();
    assert.equal(page.total, 1); assert.deepEqual(page.items, []); assert.equal(typeof page.catalog_version, "string");
    const metadata = await (await json("/api/sessions/metadata?id=a-history")).json();
    assert.equal(metadata.item.connection_id, "remote-a"); assert.equal(metadata.item.id, "a-history");
    assert.equal((await json("/api/sessions/metadata?id=missing")).status, 404);
    const version = await (await json("/api/sessions/catalog-version")).json();
    assert.equal(version.catalog_version, page.catalog_version);
    const cursorIds = [];
    let cursor;
    do {
      const result = await (await json('/api/sessions?paging=cursor&limit=1' + (cursor ? `&cursor=${cursor}` : ''))).json();
      assert.equal('total' in result, false); assert.equal(result.catalog_version, version.catalog_version);
      cursorIds.push(...result.items.map(item => item.id));
      cursor = result.next_cursor;
      assert.equal(result.has_more, cursor !== null);
    } while (cursor);
    assert.deepEqual(cursorIds, ['local-history', 'b-history', 'a-history']);
    await json("/__fixture/control", { hold: "list:builtin" });
    const blocked = json("/api/sessions?paging=cursor&limit=200&connection_id=builtin&include_legacy=1");
    try { assert.equal((await json("/api/sessions/metadata?id=local-history")).status, 200); }
    finally { await json("/__fixture/control", { release: "list:builtin" }); await blocked; }
    assert.ok(directory.connections.filter(c => c.kind === "manual_remote").every(c => c.configuration_sharing_allowed === false));
    for (const connection of directory.connections) for (const field of ["private_key_pem", "private_key", "ciphertext", "credential_ref"]) assert.equal(field in connection, false);
    await json("/__fixture/control", { unsupportedTest: true });
    const refused = await json("/api/engine-connections/remote-a/test", { expected_revision: "1" });
    assert.equal(refused.status, 501); assert.equal((await refused.json()).code, "ENGINE_IDENTITY_UNSUPPORTED");
    await json("/__fixture/control", { unsupportedTest: false });
    const verified = await json("/api/engine-connections/remote-a/test", { expected_revision: "1" });
    assert.equal(verified.status, 200); assert.equal((await verified.json()).deployment_id, "deployment-remote-a");
    // Mutation fixtures preserve real archive/delete wire contracts and failed rows.
    await json("/__fixture/control", { archiveFailures: { "local-history": "ENGINE_UNAVAILABLE" } });
    const archiveFailed = await json("/api/sessions/update", { id: "local-history", archived: 1 });
    assert.equal(archiveFailed.status, 503); assert.equal((await archiveFailed.json()).code, "ENGINE_UNAVAILABLE");
    assert.equal((await (await json("/api/sessions/metadata?id=local-history")).json()).item.archived, 0);
    await json("/__fixture/control", { archiveFailures: {} });
    assert.deepEqual(await (await json("/api/sessions/update", { id: "local-history", archived: 1 })).json(),
      { id: "local-history", updated: true, archived: true, engine_archived: true });
    const archivedPage = await (await json("/api/sessions?paging=cursor&limit=200&archived=1&connection_id=builtin")).json();
    assert.deepEqual(archivedPage.items.map(item => item.id), ["local-history"]);
    await json("/__fixture/control", { restoreFailures: { "local-history": "ENGINE_UNAVAILABLE" } });
    const partial = await (await json("/api/sessions/batch-update", { ids: ["local-history", "a-history"], archived: 0 })).json();
    assert.deepEqual(partial.updated, ["a-history"]); assert.equal(partial.archived, false);
    assert.equal(partial.failed[0].id, "local-history");
    await json("/__fixture/control", { deleteFailures: { "local-history": "ARCHIVE_DELETE_DISABLED" } });
    const denied = await (await json("/api/sessions/batch-delete", { ids: ["local-history", "a-history"] })).json();
    assert.deepEqual(denied.deleted, []);
    assert.deepEqual(denied.failed.map(item => item.code), ["ARCHIVE_DELETE_DISABLED", "SESSION_NOT_ARCHIVED"]);
    assert.deepEqual(denied.engine_archive_failed, []);
    assert.equal((await json("/api/sessions/metadata?id=local-history")).status, 200);
    await json("/__fixture/control", { deleteFailures: {} });
    assert.deepEqual(await (await json("/api/sessions/batch-delete", { ids: ["local-history"] })).json(),
      { deleted: ["local-history"], missing: [], failed: [], engine_archive_failed: [] });
    assert.equal((await json("/api/sessions/metadata?id=local-history")).status, 404);
    // Current standalone creation requires an owner-authorized, available compatible device.
    const devices = await (await json("/api/devices")).json();
    const device = devices.items.find(item => item.device_id === devices.default_device_id);
    assert.equal(device.owner_user_id, "engine-browser-fixture");
    assert.equal(device.type, "http"); assert.equal(device.enabled, true);
    assert.equal(typeof device.config.root_path, "string");
    const deviceStatus = await (await json("/api/devices/status", {})).json();
    assert.equal(deviceStatus.engine_reachable, true);
    assert.deepEqual(deviceStatus.devices, [{ device_id: device.device_id, type: "http", online: true, root_path: device.config.root_path }]);
    const creation = { connection_id: "builtin", window_id: "fixture-window", selection_revision: "1", request_id: "standalone-contract", title: "Bound standalone fixture", standalone_device_id: device.device_id };
    assert.equal((await json("/api/sessions/create", { ...creation, standalone_device_id: "unknown" })).status, 404);
    assert.equal((await json("/api/sessions/create", { ...creation, workspaces: [] })).status, 400);
    const created = await (await json("/api/sessions/create", creation)).json();
    assert.equal(created.connection_id, "builtin"); assert.equal(created.workspaces.length, 1);
    const workspace = created.workspaces[0];
    assert.equal(workspace.id, created.active_workspace_id); assert.equal(workspace.device_id, device.device_id);
    assert.ok(workspace.path.startsWith(`${device.config.root_path}/workspaces/`));
    const retried = await (await json("/api/sessions/create", creation)).json();
    assert.equal(retried.id, created.id); assert.deepEqual(retried.workspaces, created.workspaces);
    const bound = await (await json(`/api/sessions/metadata?id=${created.id}`)).json();
    assert.deepEqual(bound.item.workspaces, created.workspaces); assert.equal(bound.item.active_workspace_id, workspace.id);
    const git = await (await json(`/api/git/status?device_id=${device.device_id}&path=${encodeURIComponent(workspace.path)}`)).json();
    assert.equal(git.state, "not_repo"); assert.equal(git.device_id, device.device_id); assert.equal(git.path, workspace.path);
    assert.deepEqual(await (await json("/api/files/list", { deviceId: device.device_id, path: workspace.path })).json(), { deviceId: device.device_id, path: workspace.path, entries: [] });
    assert.deepEqual(await (await json("/api/files/batch-list", { deviceId: device.device_id, paths: [workspace.path] })).json(), { results: [{ path: workspace.path, entries: [] }] });
    assert.equal((await json("/api/files/list", { deviceId: device.device_id, path: "/unknown" })).status, 404);
    const audit = await (await json("/__fixture/control")).json();
    assert.deepEqual(audit.unexpected, []);
    assert.ok(audit.requests.filter(r => r.path.endsWith("/test")).every(r => !("private_key_pem" in r.body)));
}));

test("fixture models explicit engine selection, deactivation and owner-aggregate reads", () => withFixture(async request => {
  const projects = "/api/projects";
  const otherOwner = { headers: { "X-User-Id": "other-fixture-owner" } };
  assert.equal((await request(projects, undefined, otherOwner)).status, 403);
  assert.equal((await request("/api/sessions", undefined, otherOwner)).status, 403);
  const projectList = await (await request(projects)).json();
  assert.deepEqual(projectList.items.map(item => [item.id, item.owner_user_id]), [
    ["project-remote-a", "engine-browser-fixture"], ["project-remote-b", "engine-browser-fixture"],
  ]);
  assert.deepEqual(await (await request(`${projects}?connection_id=builtin`)).json(), projectList);
  assert.deepEqual(await (await request(`${projects}/project-remote-a?connection_id=remote-b`)).json(), projectList.items[0]);
  const aggregate = await (await request("/api/sessions")).json();
  assert.deepEqual(aggregate.items.map(item => [item.id, item.connection_id]), [
    ["local-history", "builtin"], ["a-history", "remote-a"], ["b-history", "remote-b"],
  ]);
  assert.equal((await request("/api/sessions?connection_id=remote-a&include_legacy=1")).status, 400);
  assert.equal((await request("/api/sessions?connection_id=builtin&include_legacy=1")).status, 200);

  const directory = "/api/engine-connections";
  const audit = async () => (await request("/__fixture/control", {})).json();
  const initial = (await audit()).connections;
  const candidate = { name: "HTTP fixture", endpoint: "http://candidate.fixture.invalid:8080/engine-prefix", product_id: "fixture-candidate", private_key_pem: "synthetic-key-marker" };
  const unauthorizedTest = await request(`${directory}/test`, { ...candidate, allow_configuration_snapshot: true });
  assert.equal(unauthorizedTest.status, 400);
  assert.equal((await unauthorizedTest.json()).code, "ENGINE_CONNECTION_INVALID");
  assert.equal((await request(`${directory}/test`, candidate)).status, 200);
  await request("/__fixture/control", { unavailableCandidateSaveEndpoint: candidate.endpoint });
  const failedCreate = await request(directory, candidate);
  assert.equal(failedCreate.status, 503);
  assert.equal((await failedCreate.json()).code, "ENGINE_UNAVAILABLE");
  assert.deepEqual((await audit()).connections, initial);

  await request("/__fixture/control", { unavailableCandidateSaveEndpoint: null });
  const created = await request(directory, candidate);
  assert.equal(created.status, 200);
  const added = await created.json();
  assert.equal(added.configuration_sharing_allowed, true);
  assert.equal(added.connection_revision, "1");
  const edit = `${directory}/${added.connection_id}`;
  const patch = input => request(edit, input, { method: "PATCH" });
  const select = expected_revision => request(`${edit}/select`, { expected_revision });
  const stop = expected_revision => request(`${edit}/sharing`, { expected_revision, allow_configuration_snapshot: false });
  assert.equal((await request(`${edit}/test`, { expected_revision: "1", allow_configuration_snapshot: true })).status, 400);
  assert.equal((await request(`${edit}/select`, { expected_revision: "1", endpoint: candidate.endpoint })).status, 400);
  await request("/__fixture/control", { unsupportedSelection: true });
  const ready = await select("1");
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), added, "selecting a ready engine does not reverify or advance its revision");
  const sameAddress = await (await patch({ expected_revision: "1", name: "Renamed", endpoint: candidate.endpoint })).json();
  assert.equal(sameAddress.configuration_sharing_allowed, true);
  const newAddress = await (await patch({ expected_revision: "2", endpoint: "https://candidate.fixture.invalid/other" })).json();
  assert.equal(newAddress.configuration_sharing_allowed, false);
  const staleSelection = await select("2");
  assert.equal(staleSelection.status, 409);
  assert.equal((await staleSelection.json()).code, "ENGINE_CONTEXT_STALE");
  const identityRejected = await select("3");
  assert.equal(identityRejected.status, 501);
  assert.equal((await identityRejected.json()).code, "ENGINE_IDENTITY_UNSUPPORTED");
  assert.deepEqual((await audit()).connections, [...initial, newAddress]);

  await request("/__fixture/control", { unsupportedSelection: false });
  const selected = await select("3");
  assert.equal(selected.status, 200);
  assert.deepEqual(await selected.json(), { ...newAddress, configuration_sharing_allowed: true, connection_revision: "4" });
  assert.deepEqual((await audit()).requests.filter(entry => entry.path.endsWith("/sharing")), []);
  const staleStop = await stop("3");
  assert.equal(staleStop.status, 409);
  assert.equal((await staleStop.json()).code, "ENGINE_CONTEXT_STALE");
  const stopped = await stop("4");
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { ...newAddress, connection_revision: "5" });
  const resumed = await select("5");
  assert.equal(resumed.status, 200);
  assert.deepEqual(await resumed.json(), { ...newAddress, configuration_sharing_allowed: true, connection_revision: "6" });
  const final = await audit();
  assert.deepEqual(final.connections.slice(0, -1), initial, "mutations leave other engine identities and scopes intact");
  assert.deepEqual(final.unexpected, []);
  assert.equal(JSON.stringify(final).includes(candidate.private_key_pem), false);
}));

test("one window can observe A and B without authorizing, retrying or tearing down either local channel", () => withFixture(async request => {
  const directory = "/api/engine-connections";
  const observe = (id, signal) => request(`${directory}/device-host/selection`, {
    connection_id: id, window_id: "same-fixture-window", selection_revision: "1",
  }, { signal });
  const grant = (id, expected_revision, allow) => request(`${directory}/${id}/local-device`, { allow, expected_revision });
  const audit = async () => (await request("/__fixture/control", {})).json();
  const share = () => request("/api/devices/share/export-local", { connection_id: "remote-a" });
  const unavailable = { state: "error", code: "DEVICE_UNAVAILABLE", retryable: false };
  const frame = async reader => JSON.parse(new TextDecoder().decode((await reader.read()).value));
  const a = new AbortController(), b = new AbortController();
  try {
    assert.deepEqual(await (await observe("remote-a")).json(), { ...unavailable, code: "DEVICE_NOT_AVAILABLE" });
    assert.deepEqual((await audit()).localChannels, {});
    assert.equal((await grant("builtin", "1", false)).status, 400);
    assert.equal((await grant("remote-a", "2", true)).status, 409);
    assert.equal((await request(`${directory}/remote-a/local-device`, { allow: true, window_id: "same-fixture-window" })).status, 400);
    await request("/__fixture/control", { exposeBuiltinLocalDevice: true, hold: "device-host-ready:remote-a" });
    const granted = await (await grant("remote-a", "1", true)).json();
    assert.equal(granted.local_device_allowed, true);
    assert.equal(granted.configuration_sharing_allowed, false);
    assert.equal(granted.connection_revision, "2");
    assert.equal((await grant("remote-b", "1", true)).status, 200);
    const [aResponse, bResponse] = await Promise.all([observe("remote-a", a.signal), observe("remote-b", b.signal)]);
    for (const response of [aResponse, bResponse]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/x-ndjson");
    }
    const aReader = aResponse.body.getReader(), bReader = bResponse.body.getReader();
    assert.deepEqual(await frame(aReader), { state: "connecting" });
    assert.deepEqual(await frame(bReader), { state: "ready" });
    assert.deepEqual((await audit()).deviceHostSelections.filter(entry => !entry.closedBy).map(entry => entry.connection_id).sort(), ["remote-a", "remote-b"]);
    assert.equal((await share()).status, 409);
    await request("/__fixture/control", { release: "device-host-ready:remote-a" });
    assert.deepEqual(await frame(aReader), { state: "ready" });
    await aReader.cancel();
    assert.equal((await share()).status, 200, "copy uses the ready connection after its observer leaves, without window headers");
    await request("/__fixture/control", { failLocalChannel: "remote-a" });
    assert.deepEqual(await (await observe("remote-a")).json(), unavailable);
    assert.deepEqual((await audit()).localChannels, { "remote-a": unavailable, "remote-b": { state: "ready" } });
    assert.equal((await (await grant("remote-a", "2", true)).json()).connection_revision, "3");
    assert.equal((await share()).status, 200, "explicit same-value grant retries the channel");
    const revoked = await (await grant("remote-a", "3", false)).json();
    assert.equal(revoked.local_device_allowed, false);
    assert.equal(revoked.configuration_sharing_allowed, false);
    assert.equal((await share()).status, 403);
    const final = await audit();
    assert.deepEqual(final.localChannels, { "remote-b": { state: "ready" } });
    assert.ok(final.deviceHostSelections.some(entry => entry.connection_id === "remote-b" && !entry.closedBy));
    assert.equal(JSON.stringify(final).includes("fixture-only-local-device-token"), false);
    await bReader.cancel();
  } finally {
    a.abort();
    b.abort();
  }
}));
