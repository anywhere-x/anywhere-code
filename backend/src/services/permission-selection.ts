/** Product choice identity is independent of the engine's closed preset references. */
export function permissionForGroup(id: string): { preset: string; name?: string; attitude?: "ai_review"; description?: string } {
  return id === "ai_review"
    ? { preset: "workspace_default", name: "ai_review", attitude: "ai_review", description: "Workspace default permissions remain in effect; AI approval is not unrestricted access. Run ordinary operations inside the permitted scope normally. If a user-requested Bash command needs to run outside the sandbox, first request approval by supplying a non-empty sandbox_escape_reason explaining why. If sandbox restrictions block a required command, submit a new request with that reason instead of repeating it unchanged or bypassing restrictions. An AI reviewer approves or rejects the request; no user click is needed, and approval is not guaranteed. Device-declared sandbox limits still apply; Windows command sandboxes do not isolate reads or credentials. File permissions and red lines still apply. Sandbox escape does not grant sudo or administrator privileges." }
    : { preset: id };
}
