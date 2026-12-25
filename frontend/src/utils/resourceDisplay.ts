import type { SkillItem, ToolItem, SubagentItem } from '../api'
import { t } from '../composables/useLocale'

export type ResourceKind = 'skills' | 'rules' | 'tools' | 'subagents'
type SourceMetadata = Pick<SkillItem, 'source' | 'state_key' | 'discovered_from'>
  & Partial<Pick<SkillItem, 'location'>>
  & Partial<Pick<ToolItem, 'source_path' | 'origin' | 'source_kind'>>
  & Partial<Pick<SubagentItem, 'diagnostics'>>
type DiscoverySource = 'agents' | 'cursor' | 'codex' | 'claude' | 'other' | `provider:${string}`

const directories: Record<string, DiscoverySource> = {
  '.agents': 'agents', '.cursor': 'cursor', '.codex': 'codex', '.claude': 'claude',
}
const providers: Record<string, DiscoverySource> = {
  'agents convention': 'agents', agents: 'agents', cursor: 'cursor', codex: 'codex',
  claude: 'claude', 'claude code': 'claude', 'claude code (project)': 'claude',
}
const names = { cursor: 'Cursor', codex: 'Codex', claude: 'Claude Code' }

function isPath(value: string): boolean {
  return /[\\/]/.test(value) || value.startsWith('.') || value.startsWith('~')
}
function stateKeyPath(row: SourceMetadata): string {
  if (!row.state_key.startsWith('discovered:')) return ''
  const path = row.state_key.slice(11)
  return /^(?:[~./\\]|[A-Za-z]:[\\/])/.test(path) ? path : ''
}

/** Only paths supplied by the resource DTO are shown; never derive a file from its resource name. */
export function resourceSourcePath(row: SourceMetadata): string {
  return row.source_path || row.location?.path
    || row.diagnostics?.find(item => item.source_path)?.source_path
    || (row.discovered_from && isPath(row.discovered_from) ? row.discovered_from : '')
    || stateKeyPath(row)
}

/** Presentation only. Complete directory segments and canonical source prefixes never inspect resource names. */
export function resourceDiscoverySource(row: SourceMetadata): DiscoverySource {
  const paths = [row.source_path, row.location?.path,
    ...(row.diagnostics?.map(item => item.source_path) ?? []),
    row.discovered_from && isPath(row.discovered_from) ? row.discovered_from : null,
    stateKeyPath(row),
  ].filter((value): value is string => !!value)
  for (const path of paths) {
    const parts = path.replace(/\\/g, '/').split('/')
    // .claude.json is an actual supported source file, not a directory-name prefix.
    for (const part of parts) {
      if (Object.hasOwn(directories, part)) return directories[part]!
      if (part === '.claude.json') return 'claude'
    }
  }
  const prefix = row.state_key.match(/^discovered:(agents|cursor|codex|claude)(?:\/|$)/)?.[1]
  const provider = (row.origin?.provider || row.discovered_from || '').trim()
  const source = prefix as DiscoverySource | undefined ?? providers[provider.toLowerCase()]
  // A path explicitly outside .agents must not be turned into the common group by a stale label.
  if (source === 'agents' && paths.length) return 'other'
  if (source) return source
  return provider && !isPath(provider) ? `provider:${provider}` : 'other'
}

export function resourceDiscoveryTitle(row: SourceMetadata, kind: ResourceKind): string {
  const source = resourceDiscoverySource(row)
  if (source === 'agents') return t(`settings.resources.common.${kind}`)
  const name = source === 'other' ? t('settings.common.otherSource')
    : source === 'cursor' || source === 'codex' || source === 'claude' ? names[source]
      : source.slice('provider:'.length)
  return t(`settings.resources.discovery.${kind}`, { source: name })
}

/** Keep producer records and enabled state intact; grouping is a reactive display projection only. */
export function groupDiscoveredResources<T extends SourceMetadata>(rows: readonly T[], kind: ResourceKind): Array<{ key: string; label: string; items: T[] }> {
  const groups = new Map<DiscoverySource, { key: string; label: string; items: T[] }>()
  for (const row of rows) {
    if (row.source !== 'discovered' || row.source_kind === 'builtin' || row.origin?.kind === 'builtin') continue
    const key = resourceDiscoverySource(row)
    const group = groups.get(key)
    if (group) group.items.push(row)
    else groups.set(key, { key, label: resourceDiscoveryTitle(row, kind), items: [row] })
  }
  return [...groups.values()]
}
