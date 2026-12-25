// A loopback OpenAI Responses model that replays scripted turns. This is the product's own fake model for
// tests that drive a real Rust engine; it is not published and is not a dependency on the engine repository.
//
// It serves exactly what the product's tests use:
//   POST /v1/responses, selected by the request header `x-mock-scenario`, streamed as SSE.
// A multi-turn scenario names its next turn in the `x-mock-next-turn` response header; the caller sends that
// value back as `x-mock-turn` together with the results of the earlier scripted tool calls.
// Unknown scenarios, a turn marker that does not fit the tool results, and malformed requests are HTTP 400.
import { createServer } from 'node:http';

const HOST = '127.0.0.1';
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

/** Every turn's `^` marks a streaming delta boundary. */
export const scenarios = Object.freeze({
  // One run without tool calls: reasoning and text.
  'one-run-basic': Object.freeze([{
    reasoning: 'The user just said hello. ^Answer directly.',
    text: 'Hello^, how can I help you?',
    usage: { prompt_tokens: 8, completion_tokens: 6, total_tokens: 14 },
  }]),
  // Two turns of tool calls, then the final answer: the session cursor advances across turns.
  'tool-loop': Object.freeze([
    { tool_calls: [{ id: 'c1', name: 'Bash', arguments: { command: 'ls' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    { tool_calls: [{ id: 'c2', name: 'Read', arguments: { path: 'a.py' } }],
      usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } },
    { text: 'both tools finished', usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 } },
  ]),
});

class MockRequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function readInput(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw new MockRequestError(413, 'MOCK_REQUEST_TOO_LARGE', 'Request body exceeds 2 MiB');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } catch {
    throw new MockRequestError(400, 'MOCK_REQUEST_INVALID', 'Expected a JSON request body');
  }
  if (typeof body?.model !== 'string' || !body.model || body.stream !== true || !Array.isArray(body.input)) {
    throw new MockRequestError(400, 'MOCK_REQUEST_INVALID', 'Expected model, stream=true and an input array');
  }
  return body.input;
}

function splitDelta(value) {
  let midpoint = Math.floor(value.length / 2);
  // Keep a surrogate pair together so each delta carries valid Unicode text.
  if (value.charCodeAt(midpoint) >= 0xdc00 && value.charCodeAt(midpoint) <= 0xdfff) midpoint++;
  return midpoint > 0 && midpoint < value.length ? [value.slice(0, midpoint), value.slice(midpoint)] : [value];
}

function markedDeltas(value) {
  const parts = value.split('^').filter(Boolean);
  return parts.length === 1 ? splitDelta(parts[0]) : parts;
}

/** The SSE frames of one turn, in the shape the engine's Responses provider parses. */
export function renderTurn(id, reply) {
  const frames = [];
  const output = [];
  const emit = (type, fields) => {
    frames.push(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: frames.length, ...fields })}\n\n`);
  };
  const identity = { id, object: 'response' };
  emit('response.created', { response: { ...identity, status: 'in_progress', output: [] } });
  const emitItem = (draft, item, deltas) => {
    const output_index = output.length;
    emit('response.output_item.added', { output_index, item: draft });
    for (const [type, fields] of deltas) emit(type, { item_id: item.id, output_index, ...fields });
    emit('response.output_item.done', { output_index, item });
    output.push(item);
  };
  if (reply.reasoning) {
    const parts = markedDeltas(reply.reasoning);
    const draft = { id: `${id}-reasoning`, type: 'reasoning', summary: [] };
    const item = { ...draft, summary: [{ type: 'summary_text', text: parts.join('') }] };
    emitItem(draft, item, parts.map(delta => ['response.reasoning_summary_text.delta', { summary_index: 0, delta }]));
  }
  if (reply.text) {
    const parts = markedDeltas(reply.text);
    const draft = { id: `${id}-message`, type: 'message', role: 'assistant', status: 'in_progress', content: [] };
    const content = [{ type: 'output_text', text: parts.join(''), annotations: [] }];
    emitItem(draft, { ...draft, status: 'completed', content },
      parts.map(delta => ['response.output_text.delta', { content_index: 0, delta }]));
  }
  for (const call of reply.tool_calls ?? []) {
    const draft = { id: `${id}-tool-${output.length}`, type: 'function_call', call_id: call.id, name: call.name,
      status: 'in_progress', arguments: '' };
    const arguments_ = JSON.stringify(call.arguments);
    emitItem(draft, { ...draft, status: 'completed', arguments: arguments_ },
      splitDelta(arguments_).map(delta => ['response.function_call_arguments.delta', { delta }]));
  }
  const usage = reply.usage ?? {};
  emit('response.completed', { response: { ...identity, status: 'completed', output, usage: {
    input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0, total_tokens: usage.total_tokens ?? 0,
  } } });
  return frames;
}

/** Select the turn a request asks for, refusing one that does not match the tool results it carries. */
export function selectTurn(name, headers, input) {
  const turns = scenarios[name];
  if (!turns) throw new MockRequestError(400, 'MOCK_SCENARIO_UNKNOWN', 'Select a supported x-mock-scenario');
  const marker = headers['x-mock-turn'];
  const index = marker === undefined ? 0 : Number(marker.split('.').at(-1)) - 1;
  if (marker !== undefined && (marker !== `${name}.${index + 1}` || !Number.isInteger(index) || turns[index] === undefined)) {
    throw new MockRequestError(400, 'MOCK_TURN_INVALID', 'x-mock-turn does not match this scenario');
  }
  const callIds = turns.map(turn => (turn.tool_calls ?? []).map(call => call.id));
  const results = new Set();
  for (const item of input) {
    if (item?.type !== 'function_call_output') continue;
    if (typeof item.call_id !== 'string' || !item.call_id || typeof item.output !== 'string') {
      throw new MockRequestError(400, 'MOCK_TOOL_RESULT_INVALID', 'Expected a call ID and a string tool output');
    }
    results.add(item.call_id);
  }
  if (callIds.slice(index).flat().some(id => results.has(id))) {
    throw new MockRequestError(400, 'MOCK_TURN_INVALID', 'x-mock-turn does not match the tool results');
  }
  if (callIds.slice(0, index).flat().some(id => !results.has(id))) {
    throw new MockRequestError(400, 'MOCK_TOOL_RESULT_MISSING', 'Expected all tool results from earlier turns');
  }
  return { frames: renderTurn(`mock-${name}-${index + 1}`, turns[index]),
    next: index + 1 < turns.length ? `${name}.${index + 2}` : null };
}

async function respond(request, response) {
  try {
    if (request.method !== 'POST' || request.url !== '/v1/responses') {
      throw new MockRequestError(404, 'MOCK_ROUTE_UNKNOWN', 'Use POST /v1/responses');
    }
    const input = await readInput(request);
    const turn = selectTurn(request.headers['x-mock-scenario'], request.headers, input);
    if (response.destroyed) return;
    if (turn.next) response.setHeader('x-mock-next-turn', turn.next);
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.end(turn.frames.join(''));
  } catch (error) {
    if (response.destroyed) return;
    if (!(error instanceof MockRequestError)) return response.destroy(error);
    if (!request.readableEnded) response.setHeader('connection', 'close');
    response.writeHead(error.status, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { type: 'invalid_request_error', code: error.code, message: error.message } }));
  }
}

/** Start the fake model on a loopback port. Returns its `/v1` base URL and a `close()` that stops it. */
export async function startMockModel() {
  const server = createServer({ requestTimeout: 15_000 }, (request, response) => { void respond(request, response); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, () => { server.off('error', reject); resolve(); });
  });
  return {
    baseUrl: `http://${HOST}:${server.address().port}/v1`,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
