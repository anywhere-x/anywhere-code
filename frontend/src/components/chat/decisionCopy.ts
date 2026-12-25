/**
 * Decision panel copy: the wording of "what is being decided" and "why it needs deciding".
 *
 * The engine declares two structured facts per approval and no sentence of its own: the question is a
 * closed `kind` plus the variables its sentence needs (`{object}` for a file, `{intent}` for a command),
 * and the reason is a closed basis `code` plus its variables (`{path}`, `{root}`, `{rule}`, `{reason}`, …).
 * The engine's `question_text` / `why_text` are fallback sentences in the engine's own English voice;
 * they are used only when the structured half is absent or names something this table does not know.
 *
 * Both values come from the engine, so they are looked up as **data**, never compiled as a message key
 * of our own: a missing code simply has no sentence and the fallback text shows through.
 */
import { fileEditTitle, patchApprovalTargets } from "../../utils/fileActionView";
import { sessionsCache } from "../../caches/resources";
import { hasMessage, t } from "../../composables/useLocale";
import type {
  ApprovalBasis,
  ApprovalQuestion,
  ApprovalRequestView,
} from "../../services/timeline/viewTypes";

/** The question kinds this table can phrase; anything else falls back to the engine's sentence. */
const QUESTION_KINDS = new Set(["write", "edit", "read", "bash", "bash_escape", "generic"]);

/**
 * The verdict layer's closed basis vocabulary (`BASIS_CODES` in the engine's permission layer, verbatim).
 *
 * Listed explicitly instead of probing the message table: `vue-i18n`'s `te()` cannot see the product's
 * flat dotted keys, and an unknown code must not silently render an untranslated token — it falls back
 * to the engine's own sentence. A table gap in either language is caught by the copy tests.
 */
export const BASIS_CODES = [
  // Path axis: the call carries a path and it was compared against a declared list
  "outside_workspace", "allowlisted", "deny_listed", "credential_dir", "read_allowed",
  "missing_path_fact", "missing_workspace_fact",
  // The tool's own statement about this call
  "sensitive_path", "tool_deny", "needs_confirmation", "read_only",
  // Commands and the sandbox around them
  "no_boundary", "no_sandbox", "sandbox_escape", "sandbox_inside",
  // Permission rules from the config
  "rule_allow", "rule_deny", "rule_ask",
  // No source spoke, and the disposition-level outcomes (who ended up deciding)
  "no_decision", "external_operation", "unattended_no_approver", "ai_review_denied", "ai_review_unavailable",
  "hook_denied", "human_denied", "approval_timeout",
] as const;

const BASIS_CODE_SET = new Set<string>(BASIS_CODES);

/** A render variable as text: only real non-empty strings count (the engine omits absent variables). */
function paramText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The question of a known kind; a kind whose variable did not arrive degrades to the generic question,
 * which is where the engine's own sentence lands in the same case ("allow {title}?"). */
function questionSentence(question: ApprovalQuestion, toolTitle: string): string {
  const object = paramText(question.params.object);
  const intent = paramText(question.params.intent);
  switch (question.kind) {
    case "write":
      if (object) return t("chat.decision.q.write", { object });
      break;
    case "edit":
      if (object) return t("chat.decision.q.edit", { object });
      break;
    case "read":
      if (object) return t("chat.decision.q.read", { object });
      break;
    case "bash":
      if (intent) return t("chat.decision.q.bash", { intent });
      break;
    case "bash_escape":
      // A request to run outside the sandbox stays heavier than an ordinary run even when the model
      // declared no intent, so the sentence says so instead of dropping the escape.
      return intent
        ? t("chat.decision.q.bashEscape", { intent })
        : t("chat.decision.q.bashEscapeNoIntent");
  }
  const title = paramText(question.params.title) || toolTitle;
  // The tool title is the engine's display name (English); the product's table carries its wording.
  const label = hasMessage(title) ? t(title) : title;
  return label ? t("chat.decision.q.generic", { title: label }) : t("chat.decision.defaultQuestion");
}

/** Only declared command approvals expose the exact command, never the remaining tool arguments. */
export function commandOf(request: ApprovalRequestView | null): string {
  if (request?.question?.kind !== "bash" && request?.question?.kind !== "bash_escape") return "";
  const command = request.arguments.command;
  return typeof command === "string" && command.trim() ? command : "";
}


function anywhereApprovalCommand(request: ApprovalRequestView): { command: string; args: Record<string, unknown> } | null {
  const tool = request.toolName.toLowerCase();
  if (!tool.includes("anywhere-app") || (!tool.includes("use_with_approval") && !tool.includes("use-with-approval"))) return null;
  const outer = request.arguments ?? {};
  const command = typeof outer.command === "string" ? outer.command : "";
  const nested = outer.args;
  const args = nested && typeof nested === "object" && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : outer;
  return command ? { command, args } : { command: "product_operation", args };
}

function anywhereApprovalQuestion(request: ApprovalRequestView): string {
  const operation = anywhereApprovalCommand(request);
  if (!operation) return "";
  const title = typeof operation.args.title === "string" ? operation.args.title : "";
  const targetId = typeof operation.args.product_session_id === "string" ? operation.args.product_session_id : "";
  const targetTitle = targetId ? sessionsCache.items.value.find(item => item.id === targetId)?.title : "";
  if (operation.command === "create_session") return title ? `是否允许创建会话“${title}”？` : "是否允许创建会话？";
  if (operation.command === "send_message") return targetTitle ? `是否允许向会话“${targetTitle}”发送消息？` : "是否允许向目标会话发送消息？";
  if (operation.command === "rename_session") return "是否允许修改会话标题？";
  if (operation.command === "interrupt_session" || operation.command === "interrupt_subagent") return "是否允许中断会话执行？";
  if (operation.command === "resolve_approval") return "是否允许处理审批请求？";
  if (operation.command === "answer_question") return "是否允许提交用户问题的回答？";
  if (operation.command === "product_operation") return "是否允许执行产品操作？";
  return `是否允许执行 ${operation.command}？`;
}

/** What needs deciding: the structured question when the kind is known, else the engine's sentence. */
export function questionOf(request: ApprovalRequestView | null): string {
  if (!request) return t("chat.decision.defaultQuestion");
  const anywhereQuestion = anywhereApprovalQuestion(request);
  if (anywhereQuestion) return anywhereQuestion;
  const question = request.question;
  if (question?.kind === "generic" && request.toolName === "apply_patch") {
    const targets = patchApprovalTargets(request.arguments);
    if (!targets.length) return t("chat.decision.q.generic", { title: fileEditTitle() });
    const questions = targets.map(target => {
      if (target.operation === "move") return t("chat.decision.q.move", { from: target.fromPath, to: target.filePath });
      const key = target.operation === "delete" ? "delete" : target.operation === "add" ? "create" : "edit";
      return t(`chat.decision.q.${key}`, { object: target.filePath });
    });
    if (targets.length > 1) questions.unshift(t("chat.decision.q.patchBatch"));
    return questions.join("\n");
  }
  if (question && QUESTION_KINDS.has(question.kind)) return questionSentence(question, request.toolTitle);
  return request.questionText || t("chat.decision.defaultQuestion");
}

/**
 * The sentence of a basis code.
 *
 * Variables a code does not carry stay absent; a code whose sentence has an optional tail
 * (`{reason}` on the rule and disposition codes) appends it through one shared phrase instead of a
 * template per combination.
 *
 * `unattended_no_approver` also carries the underlying statement's code as `cause` (what was about to
 * happen). It is deliberately not appended: that statement's own variables do not travel with it, so a
 * nested sentence would read with empty placeholders ("path  is outside the workspace"). The decision
 * panel's question already says what was about to happen; this line says why nobody could approve it.
 */
function basisSentence(basis: ApprovalBasis): string {
  if (!BASIS_CODE_SET.has(basis.code)) return "";
  const params = basis.params;
  const key = `chat.decision.basis.${basis.code}`;
  const reason = paramText(params.reason);
  const base = t(key, {
    path: paramText(params.path),
    root: paramText(params.root),
    tool: paramText(params.tool),
    rule: ruleNumber(params.rule_index),
    axis: axisLabel(params.axis),
  });
  return reason ? t("chat.decision.basis.withReason", { base, reason }) : base;
}

/** "the 3rd rule" (1-based, the engine sends a 0-based index). */
function ruleNumber(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? String(Math.trunc(value) + 1)
    : t("chat.decision.basis.ruleUnknown");
}

/** The path axis the engine compares against: reads or writes. */
function axisLabel(value: unknown): string {
  const axis = paramText(value);
  if (axis === "read") return t("chat.decision.basis.axisRead");
  if (axis === "write") return t("chat.decision.basis.axisWrite");
  return "";
}

/** Why it needs deciding: the structured reason when the code is known, else the engine's sentence. */
export function whyOf(request: ApprovalRequestView | null): string {
  if (!request) return "";
  const anywhere = anywhereApprovalCommand(request);
  if (anywhere) {
    const labels: Record<string, string> = {
      create_session: "创建会话", send_message: "发送消息", rename_session: "修改会话标题",
      interrupt_session: "中断会话", interrupt_subagent: "中断子代理",
      resolve_approval: "处理审批", answer_question: "提交回答",
    };
    return `此操作会${labels[anywhere.command] || "改变产品会话状态"}，需要你的确认。`;
  }
  const basis = request.basis;
  const sentence = basis ? basisSentence(basis) : "";
  return sentence || request.whyText;
}
