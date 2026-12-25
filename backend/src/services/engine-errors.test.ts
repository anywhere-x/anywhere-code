import { describe, expect, it, vi } from 'vitest';
import { EngineError, DeviceV11HttpError } from '@anywhere-x/engine-sdk';
import { engineErrorResponse } from './engine-errors';

describe('resource authentication errors cannot sign out the product user', () => {
  it('maps an engine stream authentication failure to a gateway error', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = engineErrorResponse(new EngineError('UNAUTHORIZED', 'Missing resource provenance', 401, { retryable: false }));
      expect(result.status).toBe(502);
      expect(result.body).toMatchObject({ code: 'UNAUTHORIZED', retryable: false });
    } finally { warn.mockRestore(); }
  });
  it('keeps missing historical resources distinct from login and authentication failures', () => {
    expect(engineErrorResponse(new EngineError('PROCESS_NOT_FOUND', 'Process no longer registered', 400))).toMatchObject({ status: 400, body: { code: 'PROCESS_NOT_FOUND' } });
    expect(engineErrorResponse(new EngineError('FORBIDDEN', 'Resource provenance unavailable', 403)).status).toBe(403);
  });
  it('preserves a device permission denial across direct and Engine transports', () => {
    const direct = Object.assign(new Error('Device denied'), { code: 'PERMISSION_DENIED' });
    const hosted = new EngineError('PERMISSION_DENIED' as EngineError['code'], 'Device denied', 400);
    const expected = { status: 403, body: { error: 'Device denied', code: 'PERMISSION_DENIED', retryable: false } };
    expect(engineErrorResponse(direct)).toEqual(expected);
    expect(engineErrorResponse(hosted)).toEqual(expected);
  });
  it('does not turn device credential errors into product user authentication challenges', () => {
    expect(engineErrorResponse(new DeviceV11HttpError(401))).toMatchObject({ status: 502, body: { code: 'CREDENTIAL_INVALID', retryable: false } });
    expect(engineErrorResponse(Object.assign(new Error('Device rejected credential'), { code: 'CREDENTIAL_INVALID', status: 401 })).status).toBe(502);
    expect(engineErrorResponse(Object.assign(new Error('Device authority revoked'), { code: 'AUTHORIZATION_REVOKED', status: 401 })).status).toBe(403);
    expect(engineErrorResponse(Object.assign(new Error('User login required'), { code: 'UNAUTHORIZED', status: 401 })).status).toBe(401);
  });
});
