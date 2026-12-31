import assert from "node:assert/strict";

export function observationItem(entry, agentId) {
  const identity = {
    item_id: entry.entry_key, kind: entry.kind, rev: entry.last_seq, seq: entry.seq, idx: entry.idx,
    agent_id: agentId, ...(entry.run_id ? { run_id: entry.run_id } : {}),
    ...(Number.isSafeInteger(entry.step) ? { step: entry.step } : {}),
    ...(entry.replaces?.length ? { replaces: entry.replaces } : {}),
  };
  if (entry.kind === "input.received") {
    const { messages: [message], kind: _kind, ...fields } = entry.payload;
    return {
      ...fields, ...identity, kind: "input", received_at: message.timestamp,
      input: { kind: "message", text: message.content, attachments: message.attachments },
    };
  }
  if (entry.kind === "model.call.content") {
    const { content, ...fields } = entry.payload;
    return { ...fields, ...identity, kind: "assistant_message", text: content };
  }
  if (entry.kind === "inbox.message") {
    const { kind: message_kind, ...fields } = entry.payload;
    return { ...fields, ...identity, message_kind };
  }
  return { ...entry.payload, ...identity };
}

export function observationOpening(sessionId, agentId, { pending = [], items = [], runId, agent, mainAgentId = agentId, subagents = [], before = null } = {}) {
  const { run_id: _runId, last_title: lastTitle, ...config } = agent ?? {};
  return {
    snapshot: {
      session_id: sessionId,
      main_agent_id: mainAgentId,
      agent_id: agentId,
      lifecycle: "active",
      activity: runId ? "running" : "idle",
      agents: [{
        rev: 1, suspended: false, stage: null, tool_sources: [],
        inherited_subagents: [], context_usage: null,
        ...config, agent_id: agentId,
        ...(typeof lastTitle === "string" ? { last_title: lastTitle } : {}),
        ...(runId ? { status: "running", run_id: runId } : { status: "idle" }),
      }],
      rev: config.rev ?? 1,
      subagents, subagents_rev: subagents.length ? 1 : 0, queued_inputs: [],
      pending_blocks: pending,
    },
    items,
    before,
    observation_cursor: mainAgentId === agentId ? `fixture-${sessionId}-1` : `fixture-${sessionId}-${agentId}-1`,
  };
}

export async function installObservationFixture(page, openings = []) {
  const sessions = Object.fromEntries(openings.map(opening => [opening.snapshot.session_id, opening]));
  await page.addInitScript(sessions => {
    const nativeFetch = window.fetch.bind(window);
    const channels = new Map();
    const routeOpenings = new Map();
    const encoder = new TextEncoder();
    const allReads = [];
    const allSubscriptions = [];
    const read = id => routeOpenings.get(id)
      ?? JSON.parse(sessionStorage.getItem(`observation-${id}`) || "null") ?? sessions[id];
    const frame = (event, data, cursor) =>
      encoder.encode(`${cursor ? `id: ${cursor}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    window.__observationFixture = {
      allReads,
      allSubscriptions,
      activeSubscriptions() {
        return [...channels.values()].reduce((count, subscribers) => count + subscribers.size, 0);
      },
      live(id, data) {
        for (const controller of channels.get(id) ?? []) controller.enqueue(frame("live", data));
      },
      update(id, data) {
        const opening = read(id);
        const cursorSequence = Number(opening.observation_cursor.split("-").at(-1)) + 1;
        const cursor = `fixture-${id}-${cursorSequence}`;
        const snapshot = data.snapshot && {
          ...data.snapshot,
          rev: Math.max(data.snapshot.rev, opening.snapshot.rev + 1),
        };
        const items = new Map(opening.items.map(item => [item.item_id, item]));
        for (const item of data.upsert_items ?? []) {
          if (!items.has(item.item_id) || item.rev > items.get(item.item_id).rev) items.set(item.item_id, item);
        }
        const next = { ...opening, snapshot: snapshot ?? opening.snapshot, items: [...items.values()], observation_cursor: cursor };
        if (routeOpenings.has(id)) routeOpenings.set(id, next);
        else sessionStorage.setItem(`observation-${id}`, JSON.stringify(next));
        const payload = snapshot ? { ...data, snapshot } : data;
        for (const controller of channels.get(id) ?? []) controller.enqueue(frame("update", payload, cursor));
        return cursor;
      },
      pending(id, items) {
        const { snapshot } = read(id);
        this.update(id, { snapshot: { ...snapshot, pending_blocks: items } });
      },
      agent(id, fields) {
        const { snapshot } = read(id);
        const agents = snapshot.agents.map(agent => {
          if (agent.agent_id !== snapshot.main_agent_id) return agent;
          const next = { ...agent, ...fields, rev: agent.rev + 1 };
          if (next.status === "idle") delete next.run_id;
          return next;
        });
        const activity = agents.some(agent => agent.status === "running") ? "running" : "idle";
        this.update(id, { snapshot: { ...snapshot, activity, agents } });
      },
      queue(id, inputs, upsertItems) {
        const { snapshot } = read(id);
        this.update(id, { snapshot: { ...snapshot, queued_inputs: inputs }, upsert_items: upsertItems });
      },
      reconnect(id) {
        const active = channels.get(id);
        for (const controller of active ?? []) controller.close();
        active?.clear();
        channels.delete(id);
      },
    };

    window.fetch = async (input, init) => {
      const pathname = new URL(String(input), location.href).pathname;
      if (pathname !== "/api/sessions/timeline/read" && pathname !== "/api/sessions/updates/subscribe") {
        return nativeFetch(input, init);
      }
      const body = JSON.parse(init.body);
      const { session_id: id, agent_id: agentId, before, run_id: runId, observation_cursor: cursor } = body;
      const targetKey = JSON.stringify([id, agentId]);
      if (init.method !== "POST") throw Error(`Unexpected observation request ${pathname} for ${id}`);
      if (pathname === "/api/sessions/timeline/read") {
        if (before !== undefined || runId !== undefined) return nativeFetch(input, init);
        allReads.push({ id, agentId });
        if (!sessions[id] || (agentId !== undefined && sessions[id].snapshot.agent_id !== agentId)) {
          const response = await nativeFetch(input, init);
          if (response.ok) {
            const opening = await response.clone().json();
            const key = opening.snapshot.agent_id === opening.snapshot.main_agent_id ? id : targetKey;
            routeOpenings.set(key, opening);
          }
          return response;
        }
        const opening = read(id);
        const { preview: _, ...page } = opening;
        return Response.json(page);
      }
      const key = routeOpenings.has(targetKey) ? targetKey : id;
      const opening = read(key);
      if (!opening || (agentId !== undefined && opening.snapshot.agent_id !== agentId)) {
        throw Error(`Unexpected observation subscription for ${id}/${agentId}`);
      }
      allSubscriptions.push({ id, agentId, cursor });
      if (cursor !== opening.observation_cursor) throw Error(`Unexpected subscription cursor ${cursor} for ${id}`);
      const active = channels.get(key) ?? new Set();
      channels.set(key, active);
      let controller;
      const stream = new ReadableStream({
        start(current) {
          controller = current;
          active.add(current);
          current.enqueue(frame("live_snapshot", { items: opening.preview ?? [] }));
          init.signal?.addEventListener("abort", () => {
            if (active.delete(current)) current.close();
          }, { once: true });
        },
        cancel() { active.delete(controller); },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    };
  }, sessions);
}

export async function waitForObservationSubscription(page, sessionId, count = 1, targetAgentId) {
  await page.waitForFunction(({ sessionId, count, targetAgentId }) =>
    window.__observationFixture.allSubscriptions.filter(({ id, agentId }) =>
      id === sessionId && (targetAgentId === undefined || agentId === targetAgentId)).length >= count,
  { sessionId, count, targetAgentId });
  const result = await page.evaluate(({ sessionId, targetAgentId }) => {
    const matches = ({ id, agentId }) =>
      id === sessionId && (targetAgentId === undefined || agentId === targetAgentId);
    return {
      reads: window.__observationFixture.allReads.filter(matches).length,
      subscriptions: window.__observationFixture.allSubscriptions.filter(matches),
    };
  }, { sessionId, targetAgentId });
  assert.equal(result.reads, 1, "one opening read for each observation, including transport reconnects");
  assert.equal(result.subscriptions.length, count);
  return result.subscriptions.at(-1).cursor;
}
