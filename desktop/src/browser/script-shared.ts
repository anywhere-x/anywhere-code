import type { BrowserScriptCommand, BrowserScriptOutput } from './script-contract';

export const SCRIPT_LIMITS = {
  codeBytes: 256 * 1024,
  commandBytes: 256 * 1024,
  outputBytes: 8 * 1024 * 1024,
  textBytes: 256 * 1024,
  outputBlocks: 200,
  rpcCount: 256,
  imageTypes: ['image/jpeg', 'image/png', 'image/webp'] as readonly string[],
} as const;

export type ScriptWorkerMessage =
  | { type: 'rpc'; id: number; command: BrowserScriptCommand }
  | { type: 'output'; block: BrowserScriptOutput['content'][number] }
  | { type: 'done'; error?: string };

/** Only messages, never host stacks, cross the execution boundary. */
export function scriptError(error: unknown): string {
  let message = 'Browser script failed';
  try {
    if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
      message = error.message;
    } else if (typeof error === 'string') message = error;
  } catch { /* An arbitrary thrown object may have a throwing message getter. */ }
  return message
    .replace(/(['"])(?:file:\/\/)?\/[^'"\r\n]*\1/g, "'[path]'")
    .replace(/(?:file:\/\/\/[^\s'"<>)]*|(?<![\w:/])\/[^\s'"<>),;]*)/g, '[path]')
    .replace(/[A-Za-z]:\\[^\s'"<>)]*/g, '[path]')
    .replace(/\b(?:Bearer\s+)[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/\b(password|passwd|(?:access[_-]?|refresh[_-]?)?token|secret|api[_-]?key|credential|authorization|cookie)(["']?\s*[=:]\s*["']?)[^\s,;"']+/gi, '$1$2[redacted]')
    .slice(0, 2048);
}
