import type { SideChatSourceAnchorDTO } from '../../../contracts/side-chat'
import type { TimelineNode } from '@anywhere-x/conversation-skeleton'

/** A DOMRect-like value used by the connector geometry helpers. */
export interface SideChatSourceRect {
  left: number
  top: number
  width: number
  height: number
  right?: number
  bottom?: number
}

export interface SideChatSourcePoint {
  x: number
  y: number
}

export interface SideChatSourceGeometry {
  from: SideChatSourcePoint
  to: SideChatSourcePoint
  path: string
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Parse the backend's committed source-card anchor without accepting a partial coordinate.
 * `context_entry_id` is provenance only. Keep the original coordinate even when a display-only
 * removal later requires locating a surviving neighbour; never rewrite the stored provenance.
 */
export function parseSideChatSourceAnchor(value: unknown): SideChatSourceAnchorDTO | undefined {
  const record = recordOf(value)
  if (
    !record ||
    !nonEmptyString(record.session_id) ||
    !nonEmptyString(record.agent_id) ||
    !nonEmptyString(record.context_entry_id) ||
    !nonNegativeInteger(record.context_rev) ||
    !nonNegativeInteger(record.seq) ||
    !nonNegativeInteger(record.idx) ||
    !nonEmptyString(record.entry_key) ||
    !(record.run_id === null || nonEmptyString(record.run_id))
  ) {
    return undefined
  }
  return {
    session_id: record.session_id,
    agent_id: record.agent_id,
    context_entry_id: record.context_entry_id,
    context_rev: record.context_rev,
    seq: record.seq,
    idx: record.idx,
    entry_key: record.entry_key,
    run_id: record.run_id,
  }
}

/** Parse the side-chat source anchor from ordinary session metadata. */
export function sideChatSourceAnchorFromMetadata(
  metadata: unknown,
): SideChatSourceAnchorDTO | undefined {
  const record = recordOf(metadata)
  if (
    record?.kind !== 'side_chat' ||
    !nonEmptyString(record.source_session_id) ||
    !nonEmptyString(record.source_agent_id)
  )
    return undefined
  const anchor = parseSideChatSourceAnchor(record.source_anchor)
  if (
    !anchor ||
    anchor.session_id !== record.source_session_id ||
    anchor.agent_id !== record.source_agent_id
  )
    return undefined
  return anchor
}

/** The node's original engine key; `input.received` has a different presentation key. */
export function sourceEntryKeyOf(node: TimelineNode): string {
  const sourceEntryKey = (node as TimelineNode & { sourceEntryKey?: unknown }).sourceEntryKey
  return typeof sourceEntryKey === 'string' && sourceEntryKey.length > 0 ? sourceEntryKey : node.key
}

/** The run identity represented by a projected node, including the run card itself. */
export function sourceRunIdOf(node: TimelineNode): string | null {
  if (node.kind === 'run') {
    const runId = (node as TimelineNode & { runId?: unknown }).runId
    return typeof runId === 'string' && runId.length > 0 ? runId : null
  }
  return typeof node.runKey === 'string' && node.runKey.length > 0 ? node.runKey : null
}

/** Exact source identity check. A run or sequence match alone is deliberately insufficient. */
export function sideChatSourceAnchorMatchesNode(
  anchor: SideChatSourceAnchorDTO,
  node: TimelineNode,
): boolean {
  return (
    sourceEntryKeyOf(node) === anchor.entry_key &&
    node.seq === anchor.seq &&
    node.idx === anchor.idx &&
    sourceRunIdOf(node) === anchor.run_id
  )
}

/** Find only the committed node represented by the full anchor identity. */
export function findSideChatSourceNode(
  nodes: ReadonlyArray<TimelineNode>,
  anchor: SideChatSourceAnchorDTO,
): TimelineNode | undefined {
  return nodes.find((node) => sideChatSourceAnchorMatchesNode(anchor, node))
}

type PositionedSourceNode = TimelineNode & { seq: number; idx: number }

/** Live fragments, inbox placeholders and synthetic summaries have no committed source key. */
function committedSourceNode(node: TimelineNode): node is PositionedSourceNode {
  return nonEmptyString(node.sourceEntryKey) && nonNegativeInteger(node.seq)
    && nonNegativeInteger(node.idx) && node.unread !== true && node.transient !== true
}

function compareSourceDistance(a: PositionedSourceNode, b: PositionedSourceNode, anchor: SideChatSourceAnchorDTO): number {
  const seqDistance = Math.abs(a.seq - anchor.seq) - Math.abs(b.seq - anchor.seq)
  if (seqDistance) return seqDistance
  if (a.seq === b.seq) {
    // idx orders cards emitted at the same journal sequence. Outside that sequence choose
    // its facing edge; between equidistant sequences choose the earlier one.
    const idxDistance = a.seq === anchor.seq
      ? Math.abs(a.idx - anchor.idx) - Math.abs(b.idx - anchor.idx)
      : a.seq < anchor.seq ? b.idx - a.idx : a.idx - b.idx
    if (idxDistance) return idxDistance
  }
  return a.seq - b.seq || a.idx - b.idx || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

/** Prefer the original card; otherwise choose the nearest surviving committed coordinate. */
export function findNearestSideChatSourceNode(
  nodes: ReadonlyArray<TimelineNode>,
  anchor: SideChatSourceAnchorDTO,
): TimelineNode | undefined {
  const exact = findSideChatSourceNode(nodes, anchor)
  if (exact) return exact
  let nearest: PositionedSourceNode | undefined
  for (const node of nodes) {
    if (committedSourceNode(node) && (!nearest || compareSourceDistance(node, nearest, anchor) < 0)) nearest = node
  }
  return nearest
}

export type SideChatSourceLookup =
  | { kind: 'node'; node: TimelineNode }
  | { kind: 'run'; runId: string }
  | { kind: 'older' }
  | { kind: 'missing' }

/**
 * Decide the next read before accepting a neighbour. A summary may omit a closer tool;
 * isolated old SSE updates do not prove paging coverage. Only successful page boundaries
 * and version-matched detail receipts can close those gaps.
 */
export function lookupSideChatSource(
  nodes: ReadonlyArray<TimelineNode>,
  anchor: SideChatSourceAnchorDTO,
  coverage: { hasMore: boolean; historyStartSeq: number | null; completeRunIds: ReadonlySet<string> },
): SideChatSourceLookup {
  const exact = findSideChatSourceNode(nodes, anchor)
  if (exact) return { kind: 'node', node: exact }
  const nearest = findNearestSideChatSourceNode(nodes, anchor)
  const distance = nearest ? Math.abs(nearest.seq! - anchor.seq) : Infinity
  let neededRun: { runId: string; distance: number } | undefined
  for (const run of nodes) {
    if (run.kind !== 'run' || !committedSourceNode(run) || run.loadState !== 'summary') continue
    const runId = sourceRunIdOf(run)
    if (!runId || coverage.completeRunIds.has(runId)) continue
    // Run seq is its starting coordinate; a finished main-agent run's forkToSeq is
    // the journal end. A legacy missing end is unbounded, never guessed from its start.
    const end = nonNegativeInteger(run.forkToSeq) && run.forkToSeq >= run.seq ? run.forkToSeq : Infinity
    const lowerBound = Math.max(run.seq - anchor.seq, anchor.seq - end, 0)
    if (lowerBound > distance) continue
    if (!neededRun || lowerBound < neededRun.distance || (lowerBound === neededRun.distance && runId === anchor.run_id)) {
      neededRun = { runId, distance: lowerBound }
    }
  }
  if (neededRun) return { kind: 'run', runId: neededRun.runId }
  // Runs on earlier pages end before this successful page's first run. Continue only
  // when that unseen region could still beat the current distance (ties included above).
  if (coverage.hasMore && (coverage.historyStartSeq === null || coverage.historyStartSeq > anchor.seq - distance)) {
    return { kind: 'older' }
  }
  return nearest ? { kind: 'node', node: nearest } : { kind: 'missing' }
}

/** Anchor identity is checked independently of the timeline's local node store. */
export function sideChatSourceAnchorBelongsTo(
  anchor: SideChatSourceAnchorDTO,
  sessionId: string,
  agentId: string,
): boolean {
  return anchor.session_id === sessionId && anchor.agent_id === agentId
}

function edge(rect: SideChatSourceRect, side: 'left' | 'right'): SideChatSourcePoint {
  const right = rect.right ?? rect.left + rect.width
  return {
    x: side === 'left' ? rect.left : right,
    y: rect.top + rect.height / 2,
  }
}

function relative(
  point: SideChatSourcePoint,
  container: Pick<SideChatSourceRect, 'left' | 'top'>,
): SideChatSourcePoint {
  return { x: point.x - container.left, y: point.y - container.top }
}

function numberText(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

function sourceBend(
  from: SideChatSourcePoint,
  to: SideChatSourcePoint,
): { direction: 1 | -1; bend: number } {
  const direction: 1 | -1 = to.x >= from.x ? 1 : -1
  const horizontal = Math.abs(to.x - from.x)
  const vertical = Math.abs(to.y - from.y)
  return { direction, bend: Math.min(180, Math.max(28, horizontal * 0.46 + vertical * 0.08)) }
}

/** Build the SVG cubic `C` path used by the source connector. */
export function sideChatSourceCubicPath(
  from: SideChatSourcePoint,
  to: SideChatSourcePoint,
): string {
  const { direction, bend } = sourceBend(from, to)
  const firstControl = { x: from.x + direction * bend, y: from.y }
  const secondControl = { x: to.x - direction * bend, y: to.y }
  return [
    'M',
    numberText(from.x),
    numberText(from.y),
    'C',
    numberText(firstControl.x),
    numberText(firstControl.y),
    numberText(secondControl.x),
    numberText(secondControl.y),
    numberText(to.x),
    numberText(to.y),
  ].join(' ')
}

/** The small overlay bounds needed to contain the cubic and its endpoint dots. */
export function sideChatSourceOverlayBounds(
  from: SideChatSourcePoint,
  to: SideChatSourcePoint,
  padding = 12,
): SideChatSourceRect {
  const { direction, bend } = sourceBend(from, to)
  const firstControlX = from.x + direction * bend
  const secondControlX = to.x - direction * bend
  const left = Math.min(from.x, to.x, firstControlX, secondControlX) - padding
  const top = Math.min(from.y, to.y) - padding
  const right = Math.max(from.x, to.x, firstControlX, secondControlX) + padding
  const bottom = Math.max(from.y, to.y) + padding
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) }
}

/**
 * Compute endpoints on the facing edges of two elements in one overlay coordinate system.
 * This is pure so layout tests can exercise it without Vue or a browser.
 */
export function sideChatSourceGeometry(
  fromRect: SideChatSourceRect,
  toRect: SideChatSourceRect,
  containerRect: Pick<SideChatSourceRect, 'left' | 'top'> = { left: 0, top: 0 },
): SideChatSourceGeometry {
  const fromCenter = fromRect.left + fromRect.width / 2
  const toCenter = toRect.left + toRect.width / 2
  const fromEdge = fromCenter <= toCenter ? 'right' : 'left'
  const toEdge = fromCenter <= toCenter ? 'left' : 'right'
  const from = relative(edge(fromRect, fromEdge), containerRect)
  const to = relative(edge(toRect, toEdge), containerRect)
  return { from, to, path: sideChatSourceCubicPath(from, to) }
}

/** True only when a target has a non-empty rectangle and intersects the viewport/container. */
export function sideChatSourceRectVisible(
  target: SideChatSourceRect,
  viewport: SideChatSourceRect,
): boolean {
  const targetRight = target.right ?? target.left + target.width
  const targetBottom = target.bottom ?? target.top + target.height
  const viewportRight = viewport.right ?? viewport.left + viewport.width
  const viewportBottom = viewport.bottom ?? viewport.top + viewport.height
  return (
    target.width > 0 &&
    target.height > 0 &&
    targetRight > viewport.left &&
    target.left < viewportRight &&
    targetBottom > viewport.top &&
    target.top < viewportBottom
  )
}

/** Endpoint visibility is stricter than rectangle intersection: a clipped edge must not leave a dangling dot. */
export function sideChatSourcePointVisible(
  point: SideChatSourcePoint,
  viewport: SideChatSourceRect,
): boolean {
  const right = viewport.right ?? viewport.left + viewport.width
  const bottom = viewport.bottom ?? viewport.top + viewport.height
  return (
    point.x >= viewport.left && point.x <= right && point.y >= viewport.top && point.y <= bottom
  )
}

export default parseSideChatSourceAnchor
