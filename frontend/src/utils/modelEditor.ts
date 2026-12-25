import type { ModelDefinition, ModelHeaderValue, ModelWire } from '../../../contracts/model-definition'
import modelDefaults from '../../../backend/src/data/model-defaults.json'
export function blankModelDefinition(): ModelDefinition {
  return { input_types: ['text/plain'], capabilities: { tool_calling: true, structured_output: false, reasoning: false },
    parameters: { max_tokens: modelDefaults.max_tokens }, extra_body: {},
    extra_headers: { 'User-Agent': modelDefaults.user_agent }, response_header_forwarding: {},
    thinking: { supports_off: true, off: {}, levels: [] } }
}
export type ConfigContainer = Record<string, unknown> | unknown[]
export type ConfigValueKind = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null'
export function configValueKind(value: unknown): ConfigValueKind {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value as ConfigValueKind
}
export function initialConfigValue(kind: ConfigValueKind): unknown {
  return ({ string: '', number: 0, boolean: false, object: {}, array: [], null: null })[kind]
}
function checkKey(key: string | number): void {
  if (!String(key).trim() || ['__proto__', 'prototype', 'constructor'].includes(String(key))) throw new Error('Invalid field name')
}
export function setConfigEntry<T extends ConfigContainer>(model: T, key: string | number, value: unknown): T {
  checkKey(key)
  if (Array.isArray(model)) { const copy = [...model]; copy[Number(key)] = value; return copy as T }
  return { ...model, [key]: value } as T
}
export function removeConfigEntry<T extends ConfigContainer>(model: T, key: string | number): T {
  if (Array.isArray(model)) { const copy = [...model]; copy.splice(Number(key), 1); return copy as T }
  const copy = { ...(model as Record<string, unknown>) }; delete copy[String(key)]; return copy as T
}
export function renameConfigEntry<T extends ConfigContainer>(model: T, oldKey: string, newKey: string): T {
  checkKey(newKey)
  if (Array.isArray(model)) throw new Error('Array positions cannot be renamed')
  if (oldKey !== newKey && Object.hasOwn(model, newKey)) throw new Error('A field with this name already exists')
  return Object.fromEntries(Object.entries(model).map(([key, value]) => [key === oldKey ? newKey : key, value])) as T
}
export function copyModelDefinition(value: ModelDefinition): ModelDefinition { return JSON.parse(JSON.stringify(value)) as ModelDefinition }
const wireFields = ['parameters', 'extra_body', 'extra_headers', 'response_header_forwarding'] as const
export function modelWireJson(value: ModelWire): string {
  return JSON.stringify(Object.fromEntries(wireFields.filter(key => key in value).map(key => [key, value[key as keyof typeof value]])), null, 2)
}
export function parseModelWireJson(text: string): ModelWire {
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object')
  const fields = new Set<string>(wireFields)
  for (const [key, entry] of Object.entries(value)) {
    if (!fields.has(key)) throw new Error('field')
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('object')
  }
  const wire = value as ModelWire
  // A saved secret mask is only meaningful inside its secret object.
  if (Object.values(wire.extra_headers ?? {}).some(value => value === '******')) throw new Error('secret')
  return wire
}
export function addThinkingLevel(value: ModelDefinition): ModelDefinition {
  const copy = copyModelDefinition(value)
  let index = 1
  while (copy.thinking.levels.some(level => level.name === `level_${index}`)) index++
  copy.thinking.levels.push({ name: `level_${index}`, parameters: {}, extra_body: {}, extra_headers: {}, response_header_forwarding: {} })
  copy.capabilities.reasoning = true
  return copy
}
export function thinkingConfigOrder(value: ModelDefinition): Array<number | 'off'> {
  const order: Array<number | 'off'> = value.thinking.levels.map((_, index) => index)
  if (value.thinking.supports_off) order.splice(value.thinking.off_position ?? 0, 0, 'off')
  return order
}
export function addOffThinkingConfiguration(value: ModelDefinition): ModelDefinition {
  const copy = copyModelDefinition(value)
  if (!copy.thinking.supports_off) {
    copy.thinking.supports_off = true
    copy.thinking.off_position = copy.thinking.levels.length
  }
  return copy
}
export function moveThinkingConfiguration(value: ModelDefinition, from: number, to: number): { definition: ModelDefinition; levelIndices: number[] } {
  const order = thinkingConfigOrder(value)
  if (from >= 0 && from < order.length && to >= 0 && to < order.length) {
    const [entry] = order.splice(from, 1)
    order.splice(to, 0, entry!)
  }
  const copy = copyModelDefinition(value)
  const levelIndices = order.filter((entry): entry is number => typeof entry === 'number')
  copy.thinking.levels = levelIndices.map(index => copy.thinking.levels[index]!)
  if (copy.thinking.supports_off) copy.thinking.off_position = order.indexOf('off')
  else delete copy.thinking.off_position
  return { definition: copy, levelIndices }
}
export function removeThinkingLevel(value: ModelDefinition, index: number): ModelDefinition {
  const copy = copyModelDefinition(value)
  if (index >= 0 && index < copy.thinking.levels.length) {
    copy.thinking.levels.splice(index, 1)
    if (copy.thinking.off_position !== undefined && index < copy.thinking.off_position) copy.thinking.off_position--
  }
  return copy
}

export function changeHeaderSecrecy(value: ModelHeaderValue, secret: boolean): ModelHeaderValue {
  const text = typeof value === 'string' ? value : value.secret
  if (secret) return { secret: text }
  return typeof value === 'object' && text === '******' ? '' : text
}
