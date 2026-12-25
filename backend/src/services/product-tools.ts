import { createEnvironmentForm, environmentCatalogue, listEnvironmentTool, requestEnvironmentTool, verifiedEnvironmentForm } from "./environment-form";
import { isProductQuestion } from "./product-question";
import { sessionTools, runSessionTool } from "./session-tools";
import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { getDb } from "../db";
import { productConfig } from "../config";
import { PRODUCT_TOOLS_MCP_NAME, type EngineMcpConfig } from "./subagents/contracts";
import type { McpCallMeta } from "@anywhere-x/engine-sdk";
import type { ProductQuestion } from "../../../contracts/product-tools";
import type { EngineContext } from "./engine/context";
import { currentEngineRequest } from "./engine/request-context";
import { captureProductToolsScope, parseProductToolsScope, productToolsScopeKey, productToolsCallerMatches, type ProductToolsScope } from "./product-tools-scope";

// One identity for the service name: the declared contract constant (it is what the server registers as).
const PRODUCT_TOOLS_NAME = PRODUCT_TOOLS_MCP_NAME;
const ASK_USER_QUESTION_NAME = "ask_user_question";
export { PRODUCT_TOOLS_MCP_NAME };

export function pendingEnvironmentRequest(owner: string, item: Record<string, unknown>) {
  const scope = captureProductToolsScope(owner, currentEngineRequest()?.context);
  return scope && verifiedEnvironmentForm(signingSecret(), scope, item);
}

const AUDIENCE = "anywhere-product-tools";
const SECRET_KEY = "product_tools_secret";

function signingSecret(): string {
  const db = getDb();
  const row = db.prepare("SELECT value FROM settings WHERE owner_user_id='local-user' AND key=?")
    .get(SECRET_KEY) as { value: string } | undefined;
  if (row) return row.value;
  const secret = randomBytes(32).toString("hex");
  db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES('local-user',?,?,?)")
    .run(SECRET_KEY, secret, new Date().toISOString());
  return secret;
}

/** Only config assembly sees plaintext. Callback authority is captured after the session binding exists. */
export function buildProductToolsMcp(owner: string, explicitContext?: EngineContext): EngineMcpConfig {
  if (!owner) throw new Error("Product tools call is missing the account identity");
  const scope = captureProductToolsScope(owner, explicitContext ?? currentEngineRequest()?.context);
  const purpose = scope ? "callback" : "catalogue";
  const key = `product_tools_token:${productToolsScopeKey(scope)}`;
  const db = getDb();
  const existing = db.prepare("SELECT value FROM settings WHERE owner_user_id=? AND key=?").get(owner, key) as { value: string } | undefined;
  let token = "";
  if (existing) {
    try {
      const principal = verifyProductToolsPrincipal(`Bearer ${existing.value}`);
      if (principal.owner === owner && productToolsScopeKey(principal.scope) === productToolsScopeKey(scope)) token = existing.value;
    } catch { /* Expired/old credentials are replaced only by this explicit config producer. */ }
  }
  if (!token) {
    token = jwt.sign({ purpose, ...(scope ? { scope } : {}) }, signingSecret(), { algorithm: "HS256", subject: owner, audience: AUDIENCE, expiresIn: "24h" });
    db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(owner_user_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(owner, key, token, new Date().toISOString());
  }
  const context = explicitContext ?? currentEngineRequest()?.context;
  return { name: PRODUCT_TOOLS_NAME, transport: "http", url: `${productConfig.hookCallbackBase.replace(/\/+$/, "")}/api/product-tools/mcp`,
    ...(context?.connection.kind === "manual_remote" ? { device: "local" } : {}),
    headers: { Authorization: `Bearer ${token}` } };
}
export interface ProductToolsPrincipal { owner: string; scope?: ProductToolsScope }
export function verifyProductToolsPrincipal(authorization: string | undefined): ProductToolsPrincipal {
  if (!authorization?.startsWith("Bearer ")) throw new Error("Product tools authorization failed");
  try {
    const payload = jwt.verify(authorization.slice(7), signingSecret(), { algorithms: ["HS256"], audience: AUDIENCE, maxAge: "24h" });
    if (typeof payload === "string" || typeof payload.sub !== "string" || !payload.sub || typeof payload.iat !== "number" || typeof payload.exp !== "number" || payload.exp - payload.iat > 86400) throw new Error();
    const scope = parseProductToolsScope(payload.scope);
    if (payload.purpose === "callback") {
      if (!scope || scope.owner_user_id !== payload.sub) throw new Error();
    } else if (payload.purpose !== "catalogue" || payload.scope !== undefined) throw new Error();
    return { owner: payload.sub, ...(scope ? { scope } : {}) };
  } catch { throw new Error("Product tools authorization failed"); }
}
export function verifyProductToolsAuthorization(authorization: string | undefined): string {
  return verifyProductToolsPrincipal(authorization).owner;
}

const nonEmptyTextSchema = { type: "string", minLength: 1, pattern: "\\S" };
const questionTool = {
  name: ASK_USER_QUESTION_NAME, title: "Ask the user",
  description: "Attended only. Wait for the user. Give a nonblank panel title and at least one question: {id, title, type, options?}. IDs and titles must be nonblank; IDs must be unique. single_select and multi_select require options (distinct nonblank strings); text forbids options. No extra fields. Never ask for secrets here.",
  inputSchema: {
    type: "object" as const,
    properties: {
      title: { ...nonEmptyTextSchema, description: "Main title for the question panel." },
      questions: {
        type: "array", minItems: 1,
        items: {
          type: "object", additionalProperties: false,
          properties: {
            id: { ...nonEmptyTextSchema, description: "Unique question id within this panel." },
            title: { ...nonEmptyTextSchema, description: "The question to show the user." },
            type: { type: "string", enum: ["single_select", "multi_select", "text"] },
            options: { type: "array", minItems: 1, uniqueItems: true, items: nonEmptyTextSchema },
          },
          required: ["id", "title", "type"],
          oneOf: [
            { properties: { type: { enum: ["single_select", "multi_select"] } }, required: ["options"] },
            { properties: { type: { const: "text" } }, not: { required: ["options"] } },
          ],
        },
      },
    },
    required: ["title", "questions"], additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

// Publish the same command declarations used by the dispatcher, without changing the two MCP entry points.
export const productCommands = [listEnvironmentTool, requestEnvironmentTool, questionTool, ...sessionTools] as const;
type ProductCommand = {
  name: string;
  description: string;
  inputSchema: { required?: string[]; properties: Record<string, { type: string; enum?: string[] }> };
};

function commandHelp({ name, inputSchema, description }: ProductCommand): string {
  const required = new Set(inputSchema.required);
  const fields = Object.entries(inputSchema.properties).map(([key, field]) => {
    const type = field.enum?.join("|") ?? field.type;
    return `${key}${required.has(key) ? "" : "?"}: ${type}`;
  });
  return `${name} {${fields.join(", ")}} — ${description}`;
}

function commandTool(name: "use" | "use_with_approval", title: string, readOnlyHint: boolean) {
  const commands = productCommands.filter(tool => tool.annotations.readOnlyHint === readOnlyHint);
  return {
    name, title,
    description: `Main agent only. ${readOnlyHint ? "Queries and user prompts" : "Operations requiring approval"}. `
      + "Pass {command, args}; use {} for no arguments. See anywhere-usage-guide/references/app-control.md for examples.",
    inputSchema: {
      type: "object" as const,
      properties: {
        command: { type: "string", enum: commands.map(tool => tool.name), description: "Product command to execute." },
        args: { type: "object", additionalProperties: true,
          description: ["Arguments by command (? = optional):", ...commands.map(commandHelp)].join("\n") },
      },
      required: ["command", "args"], additionalProperties: false,
    },
    annotations: { readOnlyHint },
  };
}
const anywhereTool = commandTool("use", "Anywhere", true);
const anywhereApprovalTool = commandTool("use_with_approval", "产品操作", false);

/** The model reads this text and nothing else, so keep the engine's one-line
 *  explanation beside the code. A bare code turns a fixable argument conflict
 *  into a retry loop, because nothing says which field is wrong. */
function toolFailureText(failure: unknown): string {
  const code = (failure as { code?: unknown })?.code;
  if (typeof code !== "string" || !/^[A-Z_]{1,80}$/.test(code)) return "Session operation failed";
  const raw = (failure as { detail?: unknown })?.detail ?? (failure as { message?: unknown })?.message;
  const detail = typeof raw === "string" ? raw.trim() : "";
  if (!detail) return code;
  return detail.startsWith(code) ? detail : `${code}: ${detail}`;
}

export function createProductToolsServer(owner: string, scope?: ProductToolsScope): Server {
  const server = new Server({ name: PRODUCT_TOOLS_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [anywhereTool, anywhereApprovalTool], _meta: { protocol: "anywhere-v2", product_toolbox: "Anywhere" },
  }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const error = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
    const { name, arguments: args, _meta: meta } = request.params;
    if (name !== anywhereTool.name && name !== anywhereApprovalTool.name) return error("Unknown product tool; call Anywhere/use or Anywhere/use_with_approval");
    const envelope = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
    const command = typeof envelope.command === "string" ? envelope.command : "";
    const commandArgs = envelope.args && typeof envelope.args === "object" && !Array.isArray(envelope.args)
      ? envelope.args as Record<string, unknown> : {};
    if (!productCommands.some(tool => tool.name === command)) return error(`Unknown Anywhere command: ${command || "(missing)"}`);
    const allowed = (name === anywhereTool.name ? anywhereTool : anywhereApprovalTool).inputSchema.properties.command.enum;
    if (!allowed.includes(command)) return error(`Use the other Anywhere tool for command: ${command}`);
    if (!meta || ![meta.session_id, meta.agent_id, meta.call_id].every(value => typeof value === "string" && value.length > 0)) {
      return error("Missing the engine caller identity");
    }
    if (!scope) return error("Product question callbacks require an authorized session scope");
    if (!productToolsCallerMatches(scope, owner, meta)) return error("Session not found or not owned by the captured callback scope");
    if (meta.role !== "main") return error("Only the main agent can use product tools.");
    if (command === listEnvironmentTool.name || command === requestEnvironmentTool.name) {
      try {
        if (command === listEnvironmentTool.name) {
          if (Object.keys(commandArgs).length) return error("No arguments expected");
          return { content: [{ type: "text" as const, text: JSON.stringify({ data: environmentCatalogue(scope), presentation: { type: "environment_list", command, status: "done" } }) }], _meta: { outcome: "completed" } };
        }
        if ((meta.permission as McpCallMeta["permission"] | undefined)?.presence !== "attended") return error("User presence is required");
        const payload = createEnvironmentForm(signingSecret(), scope, meta.run_id, meta.call_id, commandArgs);
        if (!payload) return error("Provide unique environment keys and a valid public or device destination");
        return { content: [], _meta: { outcome: "suspended", block: { kind: "question", payload } } };
      } catch { return error("Environment settings are unavailable"); }
    }
    if (command !== questionTool.name) {
      try {
        const result = await runSessionTool(scope, command, commandArgs, JSON.stringify([meta.run_id, meta.call_id]), meta.agent_id as string);
        const decorated = result && typeof result === "object" && !Array.isArray(result)
          ? { ...(result as Record<string, unknown>), presentation: { type: "app_command", command, status: "done" } } : result;
        if (!productToolsCallerMatches(scope, owner, meta)) return error("Session authorization expired");
        if (decorated && typeof decorated === "object" && "error" in decorated) return error(JSON.stringify(decorated));
        return { content: [{ type: "text" as const, text: JSON.stringify(decorated) }], _meta: { outcome: "completed" } };
      } catch (failure) {
        return error(toolFailureText(failure));
      }
    }
    if (!isProductQuestion(commandArgs)) {
      return error("Provide a non-empty panel title and questions with unique non-empty ids and titles. Choice questions require non-empty unique options; text questions must not include options.");
    }
    const permission = meta.permission as McpCallMeta["permission"] | undefined;
    if (permission?.presence === "unattended") return error("The session is unattended, so no user answer is available.");
    if (permission?.presence !== "attended") return error("Missing a valid engine permission context; cannot ask the user.");
    const payload: ProductQuestion = commandArgs as ProductQuestion;
    return { content: [], _meta: { outcome: "suspended", block: { kind: "question", payload } } };
  });
  return server;
}
