import type { ProductQuestion } from "../../../contracts/product-tools";

function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Validate the product contract even for MCP clients that do not enforce the advertised schema. */
export function isProductQuestion(value: unknown): value is ProductQuestion {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some(key => key !== "title" && key !== "questions")
    || !isNonEmptyText(data.title) || !Array.isArray(data.questions) || !data.questions.length) return false;
  const ids = new Set<string>();
  for (const item of data.questions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const question = item as Record<string, unknown>;
    if (Object.keys(question).some(key => !["id", "title", "type", "options"].includes(key))
      || !isNonEmptyText(question.id) || !isNonEmptyText(question.title)) return false;
    const id = question.id.trim();
    if (ids.has(id)) return false;
    ids.add(id);
    if (question.type === "text") {
      if (Object.hasOwn(question, "options")) return false;
    } else if (question.type === "single_select" || question.type === "multi_select") {
      if (!Array.isArray(question.options) || !question.options.length
        || !question.options.every(isNonEmptyText)) return false;
      const options = question.options.map(option => option.trim());
      if (new Set(options).size !== options.length) return false;
    } else return false;
  }
  return true;
}
