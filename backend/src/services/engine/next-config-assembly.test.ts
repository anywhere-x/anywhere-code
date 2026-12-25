/** Exercise the same two boundaries as sessions/chat, not a parallel model builder. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEngineRequestConfig } from '../../routes/_sessionHelpers';
import { normalizeModelDefinition } from '../model-config';
import { PRODUCT_RUNTIME_INITIAL } from '../runtime-policy';
import { toNextInputConfig } from './request-context';

const seal = vi.hoisted(() => vi.fn(async (value: string) => ({ $enc: `sealed:${Buffer.from(value).toString('base64url')}` })));
vi.mock('./seal', () => ({ sealSecret: seal }));
beforeEach(() => { seal.mockClear(); });

const permission = { preset: 'workspace_default', name: '项目权限' };
const limits = { max_retries: 2, model_timeout_s: 120, model_output_idle_timeout_s: 180 };
function productModel(overrides: Record<string, unknown> = {}) {
  return {
    id: 'model-42', provider: 'openai', model: 'gpt-fixture', api_format: 'responses',
    api_key: 'model-key-fixture', base_url: 'http://127.0.0.1:1/v1', context_size: 128000,
    input_types: ['text/plain', 'image/png'], thinking_level: 'high',
    parameters: { temperature: 0.2, max_tokens: 4096 }, extra_body: { reasoning: { effort: 'high' } },
    extra_headers: { 'x-mock-scenario': 'one-run-basic', 'X-Secret': { secret: 'header-plaintext' } },
    response_header_forwarding: { 'x-mock-next-turn': 'x-mock-turn' }, ...overrides,
  };
}
async function assemble(modelConfig: Record<string, unknown> | null, overrides: Record<string, unknown> = {}) {
  const source = await buildEngineRequestConfig({
    agentName: 'main', agentLabel: 'Main', systemPrompt: 'test', modelConfig, permission, limitConfig: limits, ...overrides,
  });
  return toNextInputConfig(source, 'session') as {
    models: Array<Record<string, unknown>>; agent: { model_policy: Record<string, unknown> }; permission: object;
  };
}

describe('product declaration → SDK input catalogue', () => {
  it('keeps explicitly selected model identity, policy, limits and protocol fields', async () => {
    const config = await assemble(productModel());
    expect(config.models).toHaveLength(1);
    expect(config.models[0]).toEqual({
      id: 'model-42', provider: 'openai-responses', name: 'gpt-fixture', base_url: 'http://127.0.0.1:1/v1',
      context_window_tokens: 128000, input_types: ['text/plain', 'image/png'], max_tokens: 4096,
      max_retries: 2, timeout_s: 120, output_idle_timeout_s: 180, temperature: 0.2,
      api_key: { $enc: expect.stringMatching(/^sealed:/) },
      extra_headers: { 'x-mock-scenario': 'one-run-basic', 'X-Secret': { $enc: expect.stringMatching(/^sealed:/) } },
      response_header_forwarding: { 'x-mock-next-turn': 'x-mock-turn' },
      extra_body: { reasoning: { effort: 'high' } },
      default_thinking_level: 'high', thinking_levels: [{ id: 'high', extra_body: { reasoning: { effort: 'high' } } }],
    });
    expect(config.agent.model_policy).toEqual({ model_id: 'model-42', thinking_level: 'high' });
    expect(config.permission).toEqual(permission);
    expect(config.permission).not.toBe(permission);
    expect(seal.mock.calls).toEqual([['model-key-fixture'], ['header-plaintext']]);
    expect(JSON.stringify(config)).not.toMatch(/model-key-fixture|header-plaintext/);
  });
  it.each([
    ['openai', 'responses', 'openai-responses'], ['openai', 'chat', 'openai-chat'], ['anthropic', 'chat', 'anthropic-messages'],
  ])('maps %s/%s and sends the explicit custom-tools flag only for Responses', async (provider, api_format, protocol) => {
    const { models: [model] } = await assemble(productModel({ provider, api_format, supports_custom_tools: false }));
    expect(model.provider).toBe(protocol);
    if (api_format === 'responses') expect(model.supports_custom_tools).toBe(false);
    else expect(model).not.toHaveProperty('supports_custom_tools');
  });
  it('keeps the selected tier and removes the default when no tier was selected', async () => {
    const selected = await assemble(productModel({ thinking_level: 'medium', extra_body: {} }));
    expect(selected.models[0].thinking_levels).toEqual([{ id: 'medium' }]);
    expect(selected.models[0].default_thinking_level).toBe('medium');
    expect(selected.agent.model_policy).toEqual({ model_id: 'model-42', thinking_level: 'medium' });
    const none = await assemble(productModel({ thinking_level: '' }));
    expect(none.models[0].thinking_levels).toEqual([]);
    expect(none.models[0]).not.toHaveProperty('default_thinking_level');
    expect(none.agent.model_policy).toEqual({ model_id: 'model-42' });
  });
  it('does not let vendor parameters override engine fields or mutate input', async () => {
    const input = productModel({ parameters: { temperature: 0.1, max_tokens: 512, stream: true, tools: [], model: 'override' } });
    const before = structuredClone(input);
    const { models: [model] } = await assemble(input);
    expect(model.extra_body).toEqual({ reasoning: { effort: 'high' } });
    expect(model.temperature).toBe(0.1);
    expect(model.max_tokens).toBe(512);
    expect(model.name).toBe('gpt-fixture');
    expect(input).toEqual(before);
  });
  it('uses only product defaults for omitted runtime limits', async () => {
    const { models: [model] } = await assemble(productModel(), { limitConfig: undefined });
    expect(model).toMatchObject({ max_retries: PRODUCT_RUNTIME_INITIAL.max_retries,
      timeout_s: PRODUCT_RUNTIME_INITIAL.model_timeout_s, output_idle_timeout_s: PRODUCT_RUNTIME_INITIAL.model_output_idle_timeout_s });
  });
  it('detaches permission rules without dropping the display name or preset', async () => {
    const source = { ...permission, rules: [{ tools: 'Write', decision: 'ask' }] };
    const config = await assemble(productModel(), { permission: source });
    expect(config.permission).toEqual(source);
    expect(config.permission).not.toBe(source);
  });
  it('refuses absent catalogue and permission facts at the wire boundary', async () => {
    for (const config of [{ permission }, { model: { id: 'm' } }]) {
      expect(() => toNextInputConfig(config, 'session')).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_CONFIG', retryable: false }));
    }
    await expect(assemble(productModel({ id: '' }))).rejects.toMatchObject({ status: 400, code: 'INVALID_CONFIG', retryable: false });
  });
  it.each([null, productModel({ model: '' }), productModel({ api_key: '' })])('refuses unusable product models before sealing', async model => {
    await expect(assemble(model)).rejects.toMatchObject({ status: 409, code: 'MODEL_CONFIG_REQUIRED', retryable: false });
    expect(seal).not.toHaveBeenCalled();
  });
  it.each([{ max_tokens: 0 }, { max_tokens: 1.5 }, { temperature: Number.NaN }])('rejects invalid parameters when saving the model', parameters => {
    expect(() => normalizeModelDefinition({ parameters })).toThrow(expect.objectContaining({ status: 400, code: 'MODEL_CONFIG_INVALID', retryable: false }));
  });
  it('propagates a sealing failure without sending a partial configuration', async () => {
    seal.mockRejectedValueOnce(new Error('transport key unavailable'));
    await expect(assemble(productModel())).rejects.toThrow('transport key unavailable');
    expect(seal).toHaveBeenCalledTimes(1);
  });
});
