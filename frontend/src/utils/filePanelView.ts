/**
 * Content area presentation decisions for the file panel (pure functions, referenced directly by
 * the panel's computed).
 *
 * Classification semantics live in fileType: only markdown / svg have the two-state "edit ↔
 * preview" toggle; html is always in edit state inside the panel (the source stays editable), and
 * seeing the rendered result means "open in browser", handed off to the embedded browser — the
 * srcdoc iframe inside the panel runs no scripts, so multi-file and SPA pages cannot open there. In
 * the read-only case html degrades to a sandboxed iframe preview (no editor is available, and the
 * content cannot just be left blank).
 */
import type { FileCategory } from "./fileType";

/** Whether to offer the "edit / preview" toggle: markdown and svg only. */
export function hasPreviewToggle(category: FileCategory): boolean {
  return category === "markdown" || category === "svg";
}

/** Whether an html document gets an "open in browser" entry inside the panel (other categories have no such concept). */
export function opensInBrowser(category: FileCategory): boolean {
  return category === "html";
}

/** Whether the content area currently renders the editor: always false when read-only; always true for html; for markdown/svg it follows the preview state. */
export function panelShowsEditor(
  category: FileCategory,
  previewing: boolean,
  readonly: boolean,
): boolean {
  if (readonly) return false;
  if (category === "editable" || category === "html") return true;
  if (hasPreviewToggle(category)) return !previewing;
  return false;
}

/** In the read-only case html degrades to a sandboxed iframe preview (the only situation with no editor available). */
export function panelShowsHtmlPreview(category: FileCategory, readonly: boolean): boolean {
  return readonly && category === "html";
}
