/** Model-facing APP toolbox contract, independent of the server's routing logic. */
const approvalCommands = new Set([
  "create_session", "send_message", "resolve_approval", "answer_question", "rename_session", "interrupt_session", "interrupt_subagent",
]);

export function productCommand(command: string, args: Record<string, unknown>) {
  return { name: approvalCommands.has(command) ? "use_with_approval" : "use", arguments: { command, args } };
}
