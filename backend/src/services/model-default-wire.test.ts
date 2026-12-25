import Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'
import defaults from '../db/legacy-model-defaults.json'
import { SCHEMA_SQL } from '../db/schema'
import { buildModelConfigFromModelId } from './model-config'
vi.mock('./engine/seal', () => ({
  sealSecret: async (value: string) => ({ $enc: 'sealed:' + value }),
}))
import { buildEngineRequestConfig } from '../routes/_sessionHelpers'
it('every native tier in explicit saved definitions survives the real engine assembly', async () => {
  let checked = 0
  for (const rule of defaults)
    for (const [format, protocol] of Object.entries(rule.protocols)) {
      const db = new Database(':memory:')
      db.exec(SCHEMA_SQL)
      try {
        const provider = 'provider' in rule ? rule.provider : 'openai'
        db.prepare(
          "INSERT INTO providers(id,name,provider_type,enabled,api_key,created_at,updated_at) VALUES('p','P',?,1,'fixture','n','n')",
        ).run(provider)
        // The frozen defaults are tier fixtures; persist the current definition shape directly.
        const definition = {
          input_types: 'multimodal' in rule && rule.multimodal
            ? ['text/plain', 'image/jpeg', 'image/png', 'image/webp']
            : ['text/plain'],
          capabilities: {
            tool_calling: true,
            structured_output: false,
            reasoning: protocol.levels.length > 0,
          },
          parameters: { temperature: 0 },
          extra_body: {},
          extra_headers: {},
          response_header_forwarding: {},
          thinking: {
            supports_off: !('supports_off' in protocol) || protocol.supports_off !== false,
            off: 'off' in protocol ? protocol.off : {},
            levels: protocol.levels.map(level => Object.fromEntries(
              Object.entries(level).filter(([key]) => key !== 'name_en'),
            )),
          },
        }
        db.prepare(
          "INSERT INTO models(id,provider_id,provider,model,api_format,context_size,definition,created_at,updated_at) VALUES('m','p',?,'custom',?,64000,?,'n','n')",
        ).run(provider, format, JSON.stringify(definition))
        for (const level of protocol.levels) {
          const model = buildModelConfigFromModelId('m', level.name, db, 'local-user')!
          const request = await buildEngineRequestConfig({
            agentName: 'm',
            agentLabel: 'M',
            systemPrompt: 's',
            modelConfig: model,
          })
          const wire = request.model as Record<string, unknown>
          const extra = (wire.extra_body ?? {}) as Record<string, unknown>
          expect(extra).not.toHaveProperty('thinking_enable')
          expect(extra).not.toHaveProperty('reasoning_summary')
          if (format === 'responses') {
            expect(extra).not.toHaveProperty('reasoning_effort')
            expect(extra.reasoning).toBeDefined()
          }
          if (provider === 'anthropic' && extra.thinking) {
            const thinking = extra.thinking as { type: string; budget_tokens: number }
            expect(thinking.type).toBe('enabled')
            expect(Number(wire.max_tokens)).toBeGreaterThan(thinking.budget_tokens)
            expect(wire.temperature).toBe(1)
          }
          expect((request.model as Record<string, unknown>).id).toBe('m')
          expect(model.thinking_level).toBe(level.name)
          expect(model.context_size).toBe(64000)
          checked++
        }
      } finally {
        db.close()
      }
    }
  expect(checked).toBeGreaterThan(30)
})

it('subagent model selections preserve the same editable request extensions through assembly', async () => {
  const db = new Database(':memory:')
  db.exec(SCHEMA_SQL)
  try {
    db.prepare(
      "INSERT INTO providers(id,name,provider_type,enabled,api_key,created_at,updated_at) VALUES('p','P','openai',1,'fixture','n','n')",
    ).run()
    db.prepare(
      "INSERT INTO models(id,provider_id,model,api_format,definition,created_at,updated_at) VALUES('m','p','custom','responses',?,'n','n')",
    ).run(
      JSON.stringify({
        extra_headers: { 'X-Child': 'declared' },
        response_header_forwarding: { 'X-State': 'X-State' },
      }),
    )
    const model = buildModelConfigFromModelId('m', 'off', db, 'local-user')!
    const config = await buildEngineRequestConfig({
      agentName: 'm',
      agentLabel: 'M',
      systemPrompt: 's',
      modelConfig: model,
      resources: {
        skills: [],
        mcps: [],
        subagents: [{ name: 'worker', description: 'fixture', modelConfig: model }],
      },
    })
    const child = (config.subagents as Array<{ model?: Record<string, unknown> }>)[0]
    expect((config.model as Record<string, unknown>).max_tokens).toBe(8192)
    expect(child.model?.max_tokens).toBe(8192)
    expect((config.model as Record<string, unknown>).extra_headers).toEqual({ 'x-child': 'declared', 'user-agent': 'anywhere-code/0.1.0' })
    expect(child.model?.extra_headers).toEqual({ 'x-child': 'declared', 'user-agent': 'anywhere-code/0.1.0' })
    expect(child.model?.response_header_forwarding).toEqual({ 'x-state': 'x-state' })
  } finally {
    db.close()
  }
})
