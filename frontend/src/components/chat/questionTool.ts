/** Match only the product-owned tool, including its engine/MCP-qualified wire names. */
export function isQuestionTool(name: string): boolean {
  return /^(?:(?:mcp__)?anywhere(?:__|\.))?ask_user_question$/i.test(name);
}
