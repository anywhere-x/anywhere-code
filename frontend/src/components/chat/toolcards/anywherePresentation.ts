import { hasMessage, t } from "../../../composables/useLocale";

function objectOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function toolObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return objectOf(value);
  try { return objectOf(JSON.parse(value)); }
  catch { return null; }
}

/** The timeline carries the engine's qualified MCP name and the product command's flat input:
 *  `command` selects the command and its own fields sit beside it. `args` is everything except `command`. */
export function anywhereOperation(name: string | undefined, input: unknown) {
  if (name !== "anywhere-app.use" && name !== "anywhere-app.use_with_approval") return null;
  const fields = toolObject(input);
  const command = typeof fields?.command === "string" ? fields.command : "";
  if (!command) return null;
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields!)) if (key !== "command") args[key] = value;
  return { command, args };
}

export function anywhereOperationTitle(name: string | undefined, input: unknown): string | undefined {
  const operation = anywhereOperation(name, input);
  if (!operation) return undefined;
  if (operation.command === "ask_user_question") return t("chat.question.defaultTitle");
  const key = `chat.appTools.${operation.command}`;
  return operation.command && hasMessage(key) ? t(key) : t("chat.appTools.productOperation");
}
