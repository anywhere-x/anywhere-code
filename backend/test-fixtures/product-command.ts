/** Model-facing APP toolbox contract, independent of the server's routing logic.
 *  The input is flat: `command` selects the command and its own fields sit beside it. */
const approvalCommands = new Set([
  "create_session", "send_message", "resolve_approval", "answer_question", "rename_session", "interrupt_session", "interrupt_subagent",
]);

export function productCommand(command: string, fields: Record<string, unknown> = {}) {
  return { name: approvalCommands.has(command) ? "use_with_approval" : "use", arguments: { command, ...fields } };
}

/** The retired two-level shape, for tests that prove it is refused. */
export function nestedProductCommand(command: string, fields: Record<string, unknown> = {}) {
  return { name: approvalCommands.has(command) ? "use_with_approval" : "use", arguments: { command, args: fields } };
}
