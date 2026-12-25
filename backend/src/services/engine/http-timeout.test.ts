import { describe, expect, it, vi } from 'vitest';
import { EngineError } from '@anywhere-x/engine-sdk';
import { engineErrorHttpStatus } from './http-timeout';

describe('engine failures preserve the product user login boundary', () => {
  it('reports rejected engine credentials as a gateway failure, retaining the original engine error', () => {
    const error = new EngineError('UNAUTHORIZED', 'Engine rejected its product proof', 401, { retryable: false });
    expect(engineErrorHttpStatus(error)).toBe(502);
    expect(error.code).toBe('UNAUTHORIZED');
    expect(error.status).toBe(401);
    expect(error.retryable).toBe(false);
  });
  it('keeps real product authentication failures and engine permission denials distinct', () => {
    expect(engineErrorHttpStatus(Object.assign(new Error('Product login required'), { status: 401 }))).toBe(401);
    expect(engineErrorHttpStatus(new EngineError('FORBIDDEN', 'Engine denied this scope', 403))).toBe(403);
    expect(engineErrorHttpStatus(Object.assign(new Error('Unavailable'), { status: 503 }))).toBe(503);
    expect(engineErrorHttpStatus(new Error('Unknown'), 500)).toBe(500);
  });
  it('records only fixed diagnostic fields, never upstream secrets or messages', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const error = new EngineError('UNAUTHORIZED', 'Bearer TEST_SECRET_MUST_NOT_BE_LOGGED', 401, { retryable: false });
      engineErrorHttpStatus(error);
      const output = JSON.stringify(warn.mock.calls);
      expect(output).toContain('ENGINE_AUTH_REJECTED');
      expect(output).toContain('upstream_http_status');
      expect(output).not.toContain('TEST_SECRET_MUST_NOT_BE_LOGGED');
      expect(output).not.toContain('Bearer');
    } finally { warn.mockRestore(); }
  });
});
