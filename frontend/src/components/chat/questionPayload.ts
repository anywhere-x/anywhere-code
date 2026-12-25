import type { EnvironmentForm, ProductQuestion, ProductQuestionAnswer, ProductQuestionItem } from "../../../../contracts/product-tools";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();

export function environmentForm(value: unknown): EnvironmentForm | null {
  if (!record(value) || value.form !== "environment" || !text(value.proof) || !Array.isArray(value.replacing)
    || !(value.scope === "public" || value.scope === "device" && text(value.device_id))
    || !Array.isArray(value.keys) || !value.keys.length || !value.keys.every(text) || new Set(value.keys).size !== value.keys.length) return null;
  return value as EnvironmentForm;
}

export interface ParsedQuestion extends ProductQuestion { legacy?: boolean }

/** Interpret product-owned payloads, including questions already stored by earlier versions. */
export function parseQuestionPayload(value: unknown): ParsedQuestion | null {
  if (!record(value)) return null;
  if (text(value.question) && (value.options === undefined || Array.isArray(value.options) && value.options.every(text))) {
    return { legacy: true, title: value.question, questions: [{ id: "legacy", title: value.question, type: "text", options: value.options as string[] | undefined }] };
  }
  if (!text(value.title) || !Array.isArray(value.questions) || !value.questions.length) return null;
  const questions: ProductQuestionItem[] = [];
  for (const item of value.questions) {
    if (!record(item) || !text(item.id) || !text(item.title) || questions.some(q => q.id === item.id)) return null;
    if (item.type !== "single_select" && item.type !== "multi_select" && item.type !== "text") return null;
    if (item.type !== "text" && (!Array.isArray(item.options) || !item.options.length || !item.options.every(text)
      || new Set(item.options).size !== item.options.length)) return null;
    if (item.type === "text" && item.options !== undefined) return null;
    questions.push({ id: item.id, title: item.title, type: item.type, ...(Array.isArray(item.options) ? { options: item.options as string[] } : {}) });
  }
  return { title: value.title, questions };
}

export function serializeQuestionAnswers(payload: ParsedQuestion, answers: Record<string, string | string[]>): string {
  if (payload.legacy) return String(answers.legacy ?? "");
  const result: ProductQuestionAnswer = { answers: payload.questions.map(q => ({ id: q.id, answer: answers[q.id] ?? "" })) };
  return JSON.stringify(result);
}

/** Never interpret arbitrary text answers as markup; recover answers by stable question identity. */
export function questionAnswers(payload: ParsedQuestion, content: string): Record<string, string | string[]> {
  if (!content) return {};
  if (payload.legacy) return { legacy: content };
  try {
    const data: unknown = JSON.parse(content);
    if (!record(data) || !Array.isArray(data.answers)) return {};
    const result: Record<string, string | string[]> = Object.create(null);
    for (const item of data.answers) {
      if (record(item) && text(item.id) && payload.questions.some(q => q.id === item.id)
        && (typeof item.answer === "string" || Array.isArray(item.answer) && item.answer.every(text))) result[item.id] = item.answer as string | string[];
    }
    return result;
  } catch { return {}; }
}
