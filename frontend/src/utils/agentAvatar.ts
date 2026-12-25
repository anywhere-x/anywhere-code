import type { AgentAvatarConfig, AvatarColor, AvatarShape } from '../types/agentAvatar'

export const AVATAR_SHAPES = ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star'] as const satisfies readonly AvatarShape[]
/** Anywhere BOT_COLORS palette; purple retains the previously saved product color. */
export const AVATAR_COLOR_VALUES = {
  black: 'var(--color-text-primary, #000000)', brown: '#A46B36', red: '#FF263C', orange: '#FF6700',
  amber: '#FF9800', green: '#00C972', teal: '#00BCA6', blue: '#1084FE', violet: '#9159FE',
  pink: '#FF309B', gray: '#999999', purple: '#b49aee',
} as const satisfies Record<AvatarColor, string>
export const AVATAR_COLORS = Object.keys(AVATAR_COLOR_VALUES) as AvatarColor[]
const DEFAULT_SHAPES = ['blob', 'bean', 'square', 'flower', 'star', 'cloud'] as const
const DEFAULT_COLORS = ['blue', 'purple', 'green', 'orange', 'pink', 'teal'] as const

export function isAgentAvatarConfig(value: unknown): value is AgentAvatarConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return AVATAR_SHAPES.includes(candidate.shape as AvatarShape) && AVATAR_COLORS.includes(candidate.color as AvatarColor)
}

/** Two independent derivations from one identity. Shape and colour used to be the remainder
 *  and the quotient of a single hash, which made names that differ only in a trailing digit
 *  ("time-checker-1" … "-5") hash to consecutive integers: every shape, one colour. Seeding the
 *  second pass differently decouples them. */
function identityHash(identity: string, seed: number): number {
  let hash = seed >>> 0
  for (const character of identity) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0
  return hash
}

export function defaultAgentAvatar(identity = ''): AgentAvatarConfig {
  return {
    shape: DEFAULT_SHAPES[identityHash(identity, 0) % DEFAULT_SHAPES.length],
    color: DEFAULT_COLORS[identityHash(identity, 0x9e3779b9) % DEFAULT_COLORS.length],
  }
}

interface AvatarCatalogItem { state_key: string; name: string; label?: string }

/**
 * A subagent's avatar is derived from its identity, never configured. Names and resource keys are
 * identities; a display label is usable only when unambiguous. A catalog match re-keys the hash to
 * the catalog's own `name`, so a renamed display label cannot change how a subagent looks.
 */
export function resolveAgentAvatar(identity: string, catalog: readonly AvatarCatalogItem[]): AgentAvatarConfig {
  const exact = catalog.find(item => item.state_key === identity) ?? catalog.find(item => item.name === identity)
  if (exact) return defaultAgentAvatar(exact.name)
  const labels = catalog.filter(item => item.label === identity)
  if (labels.length === 1) return defaultAgentAvatar(labels[0].name)
  return defaultAgentAvatar(identity)
}
