import { Worker } from 'node:worker_threads';
import path from 'node:path';
import type { BrowserScriptCommand, BrowserScriptOutput, BrowserScriptResult, BrowserScriptTransport } from './script-contract';
import { SCRIPT_LIMITS, scriptError, type ScriptWorkerMessage } from './script-shared';

export interface RunBrowserScriptInput {
  code: string;
  title: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  transport: BrowserScriptTransport;
  onCommand?: (command: BrowserScriptCommand, result: BrowserScriptResult) => void;
  assertActive?: () => void;
}

/** Ephemeral execution boundary, not an OS security sandbox. Owner authorization stays in transport. */
export async function runBrowserScript(input: RunBrowserScriptInput): Promise<BrowserScriptOutput> {
  const content: BrowserScriptOutput['content'] = [];
  const failure = (error: unknown): BrowserScriptOutput => ({
    content: [...content, { type: 'text', text: scriptError(error) }], isError: true,
  });
  try {
    if (typeof input.code !== 'string' || Buffer.byteLength(input.code) > SCRIPT_LIMITS.codeBytes) {
      throw new Error(`Script code exceeds ${SCRIPT_LIMITS.codeBytes} bytes or is not a string`);
    }
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('Script title is required');
    if (input.timeoutMs !== undefined && (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0)) {
      throw new Error('Script timeout must be a positive finite number');
    }
    if (input.signal?.aborted) throw new Error('Browser script cancelled');
    input.assertActive?.();
  } catch (error) { return failure(error); }

  return new Promise<BrowserScriptOutput>((resolve) => {
    let worker: Worker | undefined;
    let settled = false;
    let outputBytes = 0;
    let rpcCount = 0;
    let queue = Promise.resolve();
    const timeoutMs = Math.min(input.timeoutMs ?? 60_000, 120_000);
    const checkActive = (): void => {
      if (settled) throw new Error('Browser script execution has ended');
      if (input.signal?.aborted) throw new Error('Browser script cancelled');
      input.assertActive?.();
    };
    const finish = (...errors: [] | [unknown]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', abort);
      // Settle only after termination, so no continuation survives the returned result.
      const result = errors.length ? failure(errors[0]) : { content };
      if (worker) void worker.terminate().then(() => resolve(result), () => resolve(result));
      else resolve(result);
    };
    const abort = (): void => finish(new Error('Browser script cancelled'));
    const timer = setTimeout(() => finish(new Error(`Browser script timed out after ${timeoutMs} ms`)), timeoutMs);
    input.signal?.addEventListener('abort', abort, { once: true });
    try {
      checkActive();
      worker = new Worker(path.join(__dirname, 'script-worker.js'), {
        workerData: { code: input.code },
        env: {},
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      });
      worker.on('error', (error) => finish(error));
      worker.on('exit', (code) => {
        if (!settled) finish(new Error(`Browser script Worker exited before completion (${code})`));
      });
      worker.on('message', (message: ScriptWorkerMessage) => {
        if (settled) return;
        try {
          checkActive();
          if (message.type === 'output') {
            const block = message.block;
            if (content.length >= SCRIPT_LIMITS.outputBlocks) throw new Error('Script output block limit exceeded');
            if (block.type === 'text' && typeof block.text === 'string') {
              outputBytes += Buffer.byteLength(block.text);
            } else if (block.type === 'image' && typeof block.data === 'string'
              && SCRIPT_LIMITS.imageTypes.includes(block.mimeType)) {
              outputBytes += Buffer.byteLength(block.data);
            } else throw new Error('Invalid script output');
            if (outputBytes > SCRIPT_LIMITS.outputBytes) throw new Error('Script output size limit exceeded');
            content.push(block);
          } else if (message.type === 'done') {
            if (message.error === undefined) finish();
            else finish(new Error(message.error));
          } else if (message.type === 'rpc') {
            if (++rpcCount > SCRIPT_LIMITS.rpcCount) throw new Error('Script browser command limit exceeded');
            const { id, command } = message;
            // A script may enqueue concurrent calls; only one owner command is admitted at a time.
            queue = queue.then(async () => {
              if (settled) return;
              try { checkActive(); } catch (error) { finish(error); return; }
              try {
                validateCommand(command);
                const result = await input.transport(command);
                input.onCommand?.(command, result);
                try { checkActive(); } catch (error) { finish(error); return; }
                const serialized = JSON.stringify(result);
                if (serialized === undefined || Buffer.byteLength(serialized) > SCRIPT_LIMITS.outputBytes) {
                  throw new Error('Browser command result exceeds size limit');
                }
                worker?.postMessage({ type: 'rpc-result', id, result: JSON.parse(serialized) });
              } catch (error) {
                if (settled) return;
                // Scope invalidation is fatal, including when it happens while awaiting transport.
                try { checkActive(); } catch (inactive) { finish(inactive); return; }
                worker?.postMessage({ type: 'rpc-result', id, error: scriptError(error) });
              }
            }).catch((error) => finish(error));
          } else throw new Error('Invalid script Worker message');
        } catch (error) { finish(error); }
      });
    } catch (error) { finish(error); }
  });
}

function validateCommand(command: BrowserScriptCommand): void {
  if (!command || typeof command.action !== 'string' || command.action.length > 200
    || (command.tabId !== undefined && typeof command.tabId !== 'string')
    || (command.params !== undefined && (!command.params || typeof command.params !== 'object' || Array.isArray(command.params)))
    || Object.keys(command).some((key) => !['action', 'tabId', 'params'].includes(key))) {
    throw new Error('Invalid browser script command');
  }
  if (Buffer.byteLength(JSON.stringify(command)) > SCRIPT_LIMITS.commandBytes) {
    throw new Error('Browser command exceeds size limit');
  }
}
