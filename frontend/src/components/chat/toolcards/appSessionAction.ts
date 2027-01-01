import type { AppSessionCreated, AppSessionSent } from "../../../../../contracts/product-tools";
import { anywhereOperation, toolObject } from "./anywherePresentation";
import type { ToolCall } from "./types";

export function appSessionActionView(tool: Pick<ToolCall, "name" | "args" | "result" | "status">) {
  const operation = anywhereOperation(tool.name, tool.args);
  if (!operation || (operation.command !== "create_session" && operation.command !== "send_message")) return null;
  const creating = operation.command === "create_session";
  const args = operation.args;
  const receipt = tool.status === "done"
    ? toolObject(tool.result) as Partial<AppSessionCreated | AppSessionSent> | null
    : null;
  const accepted = creating
    ? receipt?.status === "created" || receipt?.status === "already_exists"
    : receipt?.status === "delivered";
  const sessionId = accepted && typeof receipt?.session_id === "string" ? receipt.session_id : "";
  const delivery = creating && accepted ? (receipt as Partial<AppSessionCreated>)?.message : undefined;
  return {
    title: (sessionId && typeof receipt?.title === "string" ? receipt.title.trim() : "")
      || (creating && typeof args?.title === "string" ? args.title.trim() : ""),
    targetId: !creating && typeof args?.product_session_id === "string" ? args.product_session_id : "",
    message: typeof args?.message === "string" ? args.message : "",
    model: creating && typeof args?.model === "string" ? args.model.trim() : "",
    permission: creating && typeof args?.permission === "string" ? args.permission : "",
    sessionId,
    unconfirmed: !!sessionId && delivery?.status === "unconfirmed",
  };
}
