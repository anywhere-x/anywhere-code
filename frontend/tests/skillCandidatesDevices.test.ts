import assert from "node:assert/strict";
import test from "node:test";
import { skillsApi } from "../src/api";
import { fetchSkillCandidates, skillCandidatesCache, skillSlashItemsFor } from "../src/caches/resources";

(globalThis as Record<string, unknown>).window = { location: { origin: "http://localhost:9001" } };
const originalFetch = globalThis.fetch;

test("project skill requests carry the explicit device and preserve encoded paths", async () => {
  const urls: URL[] = [];
  globalThis.fetch = async input => { urls.push(new URL(String(input))); return Response.json({ items: [] }); };
  try {
    await skillsApi.listForProject("/项目/a & b", "remote:one");
    await skillsApi.listForProject("/project");
    assert.equal(urls[0].pathname, "/api/skills/project");
    assert.equal(urls[0].searchParams.get("path"), "/项目/a & b");
    assert.equal(urls[0].searchParams.get("device_id"), "remote:one");
    assert.equal(urls[1].searchParams.get("device_id"), "local");
  } finally { globalThis.fetch = originalFetch; }
});

test("same project path on different devices has separate snapshots and in-flight requests", async () => {
  const path = "/same-path-isolated";
  let release!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { release = resolve; });
  const devices: string[] = [];
  globalThis.fetch = async input => {
    const device = new URL(String(input)).searchParams.get("device_id")!;
    devices.push(device);
    return device === "remote-a" ? delayed : Response.json({ items: [{ name: "local-skill", description: "local", scope: "project" }] });
  };
  try {
    const remote = skillCandidatesCache(path, "remote-a");
    const local = skillCandidatesCache(path, "local");
    assert.notEqual(remote, local);
    assert.equal(local, skillCandidatesCache(path));
    const remotePending = remote.get();
    await local.get();
    assert.deepEqual(skillSlashItemsFor(path, "local").map(item => item.id), ["local-skill"]);
    assert.deepEqual(skillSlashItemsFor(path, "remote-a"), []);
    release(Response.json({ items: [{ name: "remote-skill", description: "remote", scope: "project" }] }));
    await remotePending;
    assert.deepEqual(skillSlashItemsFor(path, "remote-a").map(item => item.id), ["remote-skill"]);
    assert.deepEqual(skillSlashItemsFor(path, "local").map(item => item.id), ["local-skill"]);
    await local.get(); await remote.get();
    assert.deepEqual(devices, ["remote-a", "local"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("refreshing one device's project skills leaves sibling-device snapshots intact", async () => {
  const path = "/refresh-isolated";
  skillCandidatesCache(path, "remote-a").set([{ name: "a", description: "a", scope: "project" }]);
  skillCandidatesCache(path, "remote-b").set([{ name: "b", description: "b", scope: "project" }]);
  globalThis.fetch = async input => {
    assert.equal(new URL(String(input)).searchParams.get("device_id"), "remote-a");
    return Response.json({ items: [{ name: "a-new", description: "updated", scope: "project" }] });
  };
  try {
    assert.equal(await fetchSkillCandidates(path, "remote-a"), true);
    assert.deepEqual(skillSlashItemsFor(path, "remote-a").map(item => item.id), ["a-new"]);
    assert.deepEqual(skillSlashItemsFor(path, "remote-b").map(item => item.id), ["b"]);
  } finally { globalThis.fetch = originalFetch; }
});
