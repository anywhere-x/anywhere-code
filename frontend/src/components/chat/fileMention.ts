import type { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { extractAtomicTokens } from '../../utils/editorParser';

export interface FileMentionRange { from: number; to: number; query: string }
/** Call on user edits to open, or on selection changes only while already open. */
export function fileMentionAt(state: EditorState, options: { disabled?: boolean; composing?: boolean } = {}): FileMentionRange | null {
  const selection = state.selection;
  if (options.disabled || options.composing || state.readOnly || selection.ranges.length !== 1 || !selection.main.empty) return null;
  const pos = selection.main.head;
  const line = state.doc.lineAt(pos);
  const match = /(?:^|\s)@([^\s[\]()`]*)$/u.exec(state.doc.sliceString(line.from, pos));
  if (!match) return null;
  const from = pos - match[1].length - 1;
  for (const token of extractAtomicTokens(state.doc.toString())) if (token.from <= from && from < token.to) return null;
  // Check both sides: caret at the end of a code node/link still belongs to that literal region.
  for (const at of [from, Math.max(from, pos - 1)]) {
    let node = syntaxTree(state).resolveInner(at, 1);
    for (;;) {
      if (['InlineCode', 'FencedCode', 'CodeBlock', 'Link', 'Image', 'Autolink'].includes(node.name)) return null;
      if (!node.parent) break;
      node = node.parent;
    }
  }
  return { from, to: pos, query: match[1] };
}
export function mentionNavigation(key: string, index: number, count: number): { handled: boolean; index: number; select?: number; close?: boolean } {
  if (key === 'Enter' || key === 'Tab') return count ? { handled: true, index, select: index } : { handled: key === 'Enter', index, ...(key === 'Tab' ? { close: true } : {}) };
  if (key === 'Escape') return { handled: true, index, close: true };
  if (key === 'ArrowDown') return { handled: true, index: (index + 1) % (count || 1) };
  if (key === 'ArrowUp') return { handled: true, index: (index - 1 + (count || 1)) % (count || 1) };
  return { handled: false, index };
}
