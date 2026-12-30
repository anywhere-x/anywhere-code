import { createEnvironmentForm, environmentCatalogue, listEnvironmentTool, requestEnvironmentTool, verifiedEnvironmentForm } from "./environment-form";
import { isProductQuestion } from "./product-question";
import { sessionTools, runSessionTool } from "./session-tools";
import { randomBytes } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { getDb } from "../db";
import { productConfig } from "../config";
import { PRODUCT_TOOLS_MCP_NAME, type EngineMcpConfig } from "./subagents/contracts";
import type { McpCallMeta } from "@anywhere-x/engine-sdk";
import type { EngineContext } from "./engine/context";
import { currentEngineRequest } from "./engine/request-context";
import { captureProductToolsScope, parseProductToolsScope, PRODUCT_TOOLS_SCOPE_FIELDS, productToolsCallerMatches, type ProductToolsScope } from "./product-tools-scope";

// One identity for the service name: the declared contract constant (it is what the server registers as).
const PRODUCT_TOOLS_NAME = PRODUCT_TOOLS_MCP_NAME;
const ASK_USER_QUESTION_NAME = "ask_user_question";
export { PRODUCT_TOOLS_MCP_NAME };

/** How long a question waits for the user, and what the model is told when nobody answers in time.
 *  The wait is a tool wait the product opens (engine TL-10): the product says how long and what a
 *  timeout says, the engine keeps the deadline and puts the sentence in the failed tool result.
 *  Ten minutes matches how long the engine lets a human approval wait. */
const QUESTION_WAIT_MS = 10 * 60 * 1000;
export const QUESTION_TIMEOUT_RESULT = "用户在 10 分钟内没有回答，已超时结束。";

/** The block a question or a key form suspends with: the product's form, plus the two fields the
 *  engine reads. They sit on the block, never inside `payload`: the key form's proof is signed over
 *  its payload, and a field the engine strips would break the later confirmation. */
function questionBlock(payload: Record<string, unknown>) {
  return { kind: "question", payload, deadline_at: Date.now() / 1000 + QUESTION_WAIT_MS / 1000,
    timeout_result: QUESTION_TIMEOUT_RESULT };
}

export function pendingEnvironmentRequest(owner: string, item: Record<string, unknown>) {
  const scope = captureProductToolsScope(owner, currentEngineRequest()?.context);
  return scope && verifiedEnvironmentForm(signingSecret(), scope, item);
}

/** Stable callback credential. The scope is readable text and carries no time, nonce or secret, so
 *  the header a Run stored at its first input is still exactly what the product expects after any restart.
 *  Authority is the Engine's own per-call `_meta` (checked against this scope) plus the current product
 *  binding row, never a signature: anything that could reach this loopback route could already call it. */
const CREDENTIAL_PREFIX = "anywhere-v1.";
const CREDENTIAL_AUDIENCE = "anywhere-product-tools";
/** Unrelated to the callback credential: this key signs the environment-variable request forms. */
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

function encodeScope(owner: string, scope: ProductToolsScope | undefined): string {
  return Buffer.from(JSON.stringify([CREDENTIAL_AUDIENCE, owner, scope ? PRODUCT_TOOLS_SCOPE_FIELDS.map(key => scope[key]) : []]))
    .toString("base64url");
}

function decodeScope(body: string): ProductToolsPrincipal {
  const fail = () => new Error("Product tools authorization failed");
  let parsed: unknown, text: string;
  try {
    text = Buffer.from(body, "base64url").toString("utf8");
    parsed = JSON.parse(text);
  } catch { throw fail(); }
  // Decoding is lenient about a truncated tail; accept only the exact bytes the product writes.
  if (Buffer.from(text, "utf8").toString("base64url") !== body) throw fail();
  if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== CREDENTIAL_AUDIENCE) throw fail();
  const [, owner, fields] = parsed;
  if (typeof owner !== "string" || !owner || !Array.isArray(fields)) throw fail();
  if (fields.length === 0) return { owner };
  if (fields.length !== PRODUCT_TOOLS_SCOPE_FIELDS.length || fields.some(field => typeof field !== "string")) throw fail();
  const scope = parseProductToolsScope(Object.fromEntries(PRODUCT_TOOLS_SCOPE_FIELDS.map((key, index) => [key, fields[index]])));
  if (!scope || scope.owner_user_id !== owner) throw fail();
  return { owner, scope };
}

/** Only config assembly builds the credential. */
export function buildProductToolsMcp(owner: string, explicitContext?: EngineContext): EngineMcpConfig {
  if (!owner) throw new Error("Product tools call is missing the account identity");
  const scope = captureProductToolsScope(owner, explicitContext ?? currentEngineRequest()?.context);
  const context = explicitContext ?? currentEngineRequest()?.context;
  return { name: PRODUCT_TOOLS_NAME, transport: "http", url: `${productConfig.hookCallbackBase.replace(/\/+$/, "")}/api/product-tools/mcp`,
    ...(context?.connection.kind === "manual_remote" ? { device: "local" } : {}),
    headers: { Authorization: `Bearer ${CREDENTIAL_PREFIX}${encodeScope(owner, scope)}` } };
}

export interface ProductToolsPrincipal { owner: string; scope?: ProductToolsScope }
export function verifyProductToolsPrincipal(authorization: string | undefined): ProductToolsPrincipal {
  const fail = () => new Error("Product tools authorization failed");
  if (typeof authorization !== "string" || !authorization.startsWith(`Bearer ${CREDENTIAL_PREFIX}`)) throw fail();
  const body = authorization.slice(`Bearer ${CREDENTIAL_PREFIX}`.length);
  // base64url never contains ".", so the whole remainder is one body.
  if (!body || body.includes(".") || !/^[A-Za-z0-9_-]+$/.test(body)) throw fail();
  return decodeScope(body);
}

const nonEmptyTextSchema = { type: "string", minLength: 1, pattern: "\\S" };
/** One sentence for a call that does not use the two declared fields. It names the shape, so the retry
 *  does not repeat it. Covers the old `args` name, fields placed beside `command`, and a missing
 *  `command_args`. */
const SHAPE_ERROR = 'The product tools take exactly two fields: "command" is the command name and "command_args" '
  + 'is an object holding that command\'s own fields. Put the fields inside "command_args", not beside "command"; '
  + 'a command without fields takes "command_args": {}. Field names and examples: anywhere-usage-guide/references/app-control.md.';
export { SHAPE_ERROR };
const questionTool = {
  name: ASK_USER_QUESTION_NAME, title: "Ask the user",
  description: "Ask the user in a panel and wait for the answer. Rejected when the session is unattended. Use when the user must pick from options or fill in a form; a simple yes/no or open question can go in the reply instead. Give a nonblank panel title and at least one question: {id, title, type, options?}. IDs and titles must be nonblank; IDs must be unique. single_select and multi_select require options (distinct nonblank strings); text forbids options. No extra fields. Never ask for secrets here. The wait ends after 10 minutes with nobody answering; the tool then fails and does not retry on its own.",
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

/** The part of a command's declaration the help line needs; every command declares these. */
interface CommandDeclaration {
  name: string;
  description: string;
  inputSchema: { required?: string[]; properties: Record<string, { type?: string; enum?: string[]; description?: string }> };
}

/** Where a field's copied value comes from: the first command its own description names. Read from the
 *  declaration, so the line cannot drift from the schema. */
const SOURCE = /\b(list_[a-z_]+)\b/;

/** How one field is spelled on the help line: `name[?]:type[(hint)]`. The line carries what the model cannot
 *  guess: the type, whether the field is optional (optional means omit it, never null), the allowed values of
 *  an enum, and which command a copied value comes from. Full formats stay in the skill. */
function fieldHelp(key: string, field: CommandDeclaration["inputSchema"]["properties"][string], required: boolean): string {
  let hint = "";
  if (field.enum) hint = field.enum.join("|");
  else {
    const parts: string[] = [];
    // A field that must be written `model:tier` says so on the line: the format is not guessable from the type.
    if (/\bmodel:tier\b/.test(field.description ?? "")) parts.push("model:tier");
    const source = SOURCE.exec(field.description ?? "")?.[1];
    if (source) parts.push(`from ${source}`);
    hint = parts.join(", ");
  }
  const type = field.enum ? "string" : field.type ?? "string";
  return `${key}${required ? "" : "?"}:${type}${hint ? `(${hint})` : ""}`;
}

/** One line per command: its name, its fields and what it is for. The model picks the command and fills its
 *  fields from these lines; it must not have to fail once to learn them. */
function commandHelp({ name, description, inputSchema }: CommandDeclaration) {
  const required = new Set(inputSchema.required ?? []);
  const fields = Object.entries(inputSchema.properties).map(([key, field]) => fieldHelp(key, field, required.has(key)));
  const purpose = description.split(". ")[0].replace(/\.$/, "");
  return `${name} {${fields.join(", ")}} — ${purpose}`;
}

/** The input has exactly two declared fields: `command` names the product command and `command_args` holds
 *  that command's own fields. Both are required, so a command without fields takes an empty object; the
 *  top level is closed, so there is no open set of fields the model has to invent. The name is not `args`:
 *  models read that as the whole tool input and nest `command` inside it. */
const COMMAND_ARGS = "command_args";
function commandTool(name: "use" | "use_with_approval", title: string, readOnlyHint: boolean) {
  const commands = productCommands.filter(tool => tool.annotations.readOnlyHint === readOnlyHint);
  return {
    name, title,
    description: `Main agent only. ${readOnlyHint
      ? "Reads other sessions and asks the user. Use only when the user mentions another session, a message arrives from one, or the user asks to see or handle other sessions; also for asking the user a question."
      : "Changes other sessions: create, send, rename, interrupt, answer or approve. Only on the user's explicit request."} `
      + `Both fields are required. "command" is the command name. "command_args" is an object holding that command's own `
      + `fields as listed for it below, and {} when the command takes none. Each field is written name:type, or name?:type `
      + `when it is optional: omit an optional field that does not apply, and never write null. In a field's (…), a|b are `
      + `the allowed values, and "from list_x" means a value returned by that command.\nCommands:\n${commands.map(commandHelp).join("\n")}\n`
      + `Full formats and examples: anywhere-usage-guide/references/app-control.md.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        command: { type: "string", enum: commands.map(tool => tool.name), description: "Required. The product command to execute." },
        [COMMAND_ARGS]: {
          type: "object", additionalProperties: true,
          description: `Required. An object with the chosen command's own fields as listed for it in the tool description; {} when the command takes none. Omit optional fields instead of writing null.`,
        },
      },
      required: ["command", COMMAND_ARGS], additionalProperties: false,
    },
    annotations: { readOnlyHint },
  };
}
const anywhereTool = commandTool("use", "会话查询与提问", true);
const anywhereApprovalTool = commandTool("use_with_approval", "会话操作", false);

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
    const input = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
    const command = typeof input.command === "string" ? input.command : "";
    const raw = input[COMMAND_ARGS];
    // The shape is exactly two fields: `command` is a string and `command_args` is an object, and nothing
    // else is present. A command nested inside `command_args` therefore fails here as well.
    const wellShaped = typeof input.command === "string"
      && Object.keys(input).every(key => key === "command" || key === COMMAND_ARGS)
      && raw !== undefined && typeof raw === "object" && raw !== null && !Array.isArray(raw);
    if (!wellShaped) return error(SHAPE_ERROR);
    const commandArgs = raw as Record<string, unknown>;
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
        return { content: [], _meta: { outcome: "suspended", block: questionBlock(payload) } };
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
    return { content: [], _meta: { outcome: "suspended", block: questionBlock(commandArgs) } };
  });
  return server;
}
