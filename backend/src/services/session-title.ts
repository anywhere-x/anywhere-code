/** Maximum display length of a session title (characters). */
export const SESSION_TITLE_MAX_LEN = 100;

/** Clean a session title: strip the editor's file references and placeholder syntax (`[name](file://...)` links,
  * old @file/@cmd/@skill markers), collapse whitespace and truncate to the maximum length.
  * The backend is the single authority for titles and cleans before persisting, so the frontend cannot leak editor reference syntax or truncate differently. */
export function cleanSessionTitle(title: string | undefined): string {
  if (!title) return "";
  const cleaned = title
    .replace(/\[[^\]\n]*\]\(file:\/\/[^)\s]*\)/g, " ")
    .replace(/@file\[[^\]]+\]/g, " ")
    .replace(/@cmd\[[^\]]+\]/g, " ")
    .replace(/@skill\[[^\]]+\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, SESSION_TITLE_MAX_LEN);
}
