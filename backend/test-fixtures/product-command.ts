/** Model-facing APP toolbox contract, independent of the server's routing logic.
 *  The input has two fields: `command` selects the command and `command_args` holds its own fields. */
const approvalCommands = new Set([
  "create_session", "send_message", "resolve_approval", "answer_question", "rename_session", "interrupt_session", "interrupt_subagent",
]);

function toolFor(command: string) {
  return approvalCommands.has(command) ? "use_with_approval" : "use";
}

/** The declared shape. A command without fields takes an empty `command_args`. */
export function productCommand(command: string, fields: Record<string, unknown> = {}) {
  return { name: toolFor(command), arguments: { command, command_args: fields } };
}

/** Shapes a model actually sent and that must be refused: the old `args` name, fields beside `command`,
 *  and the command hidden inside the inner object. Each returns the arguments object alone. */
export const retiredShapes = {
  oldArgsName: (command: string, fields: Record<string, unknown> = {}) => ({ command, args: fields }),
  flat: (command: string, fields: Record<string, unknown>) => ({ command, ...fields }),
  commandInside: (command: string, fields: Record<string, unknown> = {}) => ({ command_args: { command, ...fields } }),
  commandInsideOldArgs: (command: string) => ({ args: { command } }),
  missingCommandArgs: (command: string) => ({ command }),
  commandArgsNotObject: (command: string) => ({ command, command_args: [] }),
};

/** Wrap one retired shape as a tool call, so a test can send it and assert the refusal. */
export function retiredCall(shape: Record<string, unknown>) {
  const command = typeof shape.command === "string" ? shape.command : "";
  return { name: toolFor(command), arguments: shape };
}
