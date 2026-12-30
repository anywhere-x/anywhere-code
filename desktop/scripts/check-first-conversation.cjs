// Exercise the installed product → SDK → Rust engine, not a checkout's node_modules.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

async function verifyFirstConversation(backendPort, connectionId, verifyWorkspace) {
  const reply = 'anywhere-package-first-turn-ok';
  const token = 'local-package-fixture-only';
  let providerRequests = 0;
  let fixtureError;
  const provider = createServer((request, response) => {
    (async () => {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(body.model, 'package-first-conversation');
      assert.ok(body.messages.some(message => message.role === 'system'
        && String(message.content).includes('<skill name="anywhere-usage-guide">')), 'Built-in skill inventory did not reach the model');
      assert.ok(body.messages.some(message => message.role === 'user'
        && String(message.content).includes('first conversation fixture')), 'First user message did not reach the model');
      const workspace = body.messages.map(message => String(message.content))
        .find(content => content.includes('## Current Workspace'));
      assert.ok(workspace, 'The first model request must carry the current workspace reminder');
      if (process.platform === 'win32') {
        assert.match(workspace, /OS: `windows`/, 'The model must receive the selected Device OS');
        assert.match(workspace, /Shell: `[^`]*(?:powershell|pwsh)\.exe`/i, 'The model must receive the selected PowerShell executable');
        assert.match(workspace, /Shell syntax: `PowerShell:/, 'The model must receive the Device Shell syntax');
      }
      providerRequests++;
      const events = [
        { choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ];
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
    })().catch(error => {
      fixtureError ??= error;
      response.writeHead(400).end();
    });
  });
  await new Promise((resolve, reject) => {
    provider.once('error', reject);
    provider.listen(0, '127.0.0.1', resolve);
  });
  try {
    const productUrl = `http://127.0.0.1:${backendPort}`;
    const post = async (route, body) => {
      const response = await fetch(`${productUrl}${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
      });
      const result = await response.json();
      assert.equal(response.status, 200, `${route}: ${result.code || 'unknown'} ${result.error || ''}`);
      return result;
    };
    const { id: providerId } = await post('/api/providers/create', {
      name: 'Packaged first conversation fixture', provider_type: 'openai',
      base_url: `http://127.0.0.1:${provider.address().port}/v1`, api_key: token,
    });
    // A chat request names a model and its thinking tier together or neither: the fixture model declares one
    // tier, and the send names it.
    const tier = 'low';
    const { id: modelId } = await post('/api/models/create', {
      provider_id: providerId, model: 'package-first-conversation', api_format: 'chat', context_size: 32000,
      definition: { thinking: { levels: [{ name: tier }] } },
    });
    const session = await post('/api/sessions/create', {
      model_id: modelId, request_id: randomUUID(), standalone_device_id: 'local',
      connection_id: connectionId, window_id: 'package-first-conversation', selection_revision: '1',
    });
    assert.ok(session.id);
    assert.equal(session.workspaces.length, 1);
    await verifyWorkspace?.(session.workspaces[0]);
    async function sendAndVerify(sessionId) {
      const before = providerRequests;
      const chat = await post('/api/sessions/chat', {
        session_id: sessionId, model_id: modelId, thinking: tier, request_id: randomUUID(), content: 'first conversation fixture',
      });
      assert.equal(chat.status, 'delivered');
      const journalUrl = `${productUrl}/api/sessions/event_journal?session_id=${encodeURIComponent(sessionId)}`;
      const deadline = performance.now() + 20000;
      let persisted = false;
      while (performance.now() < deadline) {
        if (fixtureError) throw fixtureError;
        const response = await fetch(journalUrl, { signal: AbortSignal.timeout(5000) });
        assert.equal(response.status, 200, 'First conversation journal must be reachable');
        const { items } = await response.json();
        persisted = items.some(row => row.type === 'model.call' && JSON.stringify(row.payload).includes(reply));
        if (persisted && items.some(row => row.type === 'run.ended')) break;
        persisted = false;
        await delay(50);
      }
      assert.equal(providerRequests, before + 1);
      assert.ok(persisted, 'First answer must persist before the packaged session ends');
    }
    await sendAndVerify(session.id);
    console.log('PASS: packaged first conversation includes built-in skills and workspace, and persists the model answer');
    // Home keeps the project draft id across restarts even if only creation succeeded.
    const project = await post('/api/projects', { workspaces: [{ device_id: 'local', path: session.workspaces[0].path }] });
    const draft = {
      id: `ps_${randomUUID().replaceAll('-', '')}`, model_id: modelId, project_id: project.id,
      workspaces: project.workspaces, active_workspace_id: project.workspaces[0].id,
      connection_id: connectionId, selection_revision: '1',
    };
    const created = await post('/api/sessions/create', { ...draft, window_id: 'before', request_id: randomUUID() });
    const resumed = await post('/api/sessions/create', { ...draft, window_id: 'after', request_id: randomUUID() });
    assert.equal(resumed.id, draft.id);
    assert.ok(created.engine_session_id);
    assert.equal(resumed.engine_session_id, created.engine_session_id);
    assert.equal(resumed.status, 'already_exists');
    await sendAndVerify(resumed.id);
    console.log('PASS: packaged project draft resumes its original engine session and persists the first answer');
    return { session, post, productUrl };
  } finally {
    provider.closeAllConnections();
    await new Promise((resolve, reject) => provider.close(error => error ? reject(error) : resolve()));
  }
}

module.exports = { verifyFirstConversation };
