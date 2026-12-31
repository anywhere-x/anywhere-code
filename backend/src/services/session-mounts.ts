import type { EffectivePaths, EffectivePolicy, MountedTool, SessionMounts } from "../../../contracts/session-mounts";

type Row = Record<string, unknown>;
function object(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown) { return typeof value === "string" ? value : undefined; }
function rows(value: unknown): Row[] {
  if (!Array.isArray(value) || !value.every(object)) throw new Error("Invalid overview collection");
  return value;
}
function name(row: Row) {
  if (typeof row.name !== "string" || !row.name.trim()) throw new Error("Missing declaration name");
  return row.name;
}
function tools(raw: unknown): MountedTool[] {
  return rows(raw).map(tool => {
    if (!object(tool.input_schema)) throw new Error("Invalid tool declaration");
    return {
      name: name(tool), title: text(tool.title) ?? null, description: text(tool.description) ?? "",
      input_schema: tool.input_schema,
      ...(tool.output_schema === null || object(tool.output_schema) ? { output_schema: tool.output_schema } : {}),
    };
  });
}
function paths(value: unknown): EffectivePaths {
  const strings = (v: unknown) => {
    if (!Array.isArray(v) || !v.every(x => typeof x === "string")) throw new Error("Invalid permission paths");
    return v;
  };
  if (!object(value) || !object(value.write) || !object(value.read)) throw new Error("Invalid path policy");
  return { write: { allow: strings(value.write.allow), deny: strings(value.write.deny) }, read: { deny: strings(value.read.deny) } };
}
/** An engine binding is not a grant to forward its arbitrary config or an AI reviewer's credentials. */
function policy(value: unknown): EffectivePolicy | null {
  if (!object(value)) return null;
  return {
    name: text(value.name), preset: text(value.preset), description: text(value.description),
    presence: text(value.presence), attitude: text(value.attitude),
    paths: value.paths ? paths(value.paths) : undefined,
    device_paths: object(value.device_paths)
      ? Object.fromEntries(Object.entries(value.device_paths).map(([device, item]) => [device, paths(item)])) : undefined,
    rules: value.rules == null ? undefined : rows(value.rules).map(rule => {
      const decision = rule.decision;
      if (typeof rule.tools !== "string" || (decision !== "allow" && decision !== "deny" && decision !== "ask")) throw new Error("Invalid permission rule");
      const match = rule.match;
      if (match != null && (!object(match) || Object.values(match).some(v => typeof v !== "string"))) throw new Error("Invalid rule condition");
      return { tools: rule.tools, agents: text(rule.agents), decision,
        reason: text(rule.reason), match: match as Record<string, string> | undefined };
    }),
  };
}

// Only decode the product's explicitly framed rule sections from the committed persona slot.
// Never reread the user's current rule files or include unrelated prompt text.
function ruleSections(messages: unknown): SessionMounts["rule_sections"] {
  if (!Array.isArray(messages)) return [];
  const persona = messages.find(m => m?.source === "persona")?.content;
  if (typeof persona !== "string") return [];
  const sections: SessionMounts["rule_sections"] = [];
  for (const scope of ["global", "project"] as const) {
    const begin = `<\\${scope}-rules>\n`, end = `\n<\\/${scope}-rules>`;
    const start = persona.indexOf(begin);
    if (start < 0 || start !== persona.lastIndexOf(begin)) continue;
    const finish = persona.indexOf(end, start + begin.length);
    if (finish < 0 || finish !== persona.lastIndexOf(end)) continue;
    const content = persona.slice(start + begin.length, finish);
    if (content.startsWith("- ")) sections.push({ scope, content });
  }
  return sections;
}

export function sessionMounts(raw: unknown, messages: unknown): SessionMounts | null {
  if (!object(raw) || typeof raw.is_main !== "boolean") return null;
  return {
    is_main: raw.is_main, agent_name: text(raw.agent_name) ?? null, agent_label: text(raw.agent_label) ?? null,
    builtins: tools(raw.builtins),
    mcps: rows(raw.mcps).map(service => ({
      name: name(service), transport: text(service.transport) ?? null, device: text(service.device) ?? null,
      status: service.status === "ok" || service.status === "failed" ? service.status : null,
      reason: text(service.reason) ?? null, tools: tools(service.tools),
    })),
    skills: rows(raw.skills).map(skill => ({
      name: name(skill), description: text(skill.description) ?? null,
      device: text(skill.device) ?? null, path: text(skill.path) ?? null,
    })),
    subagents: rows(raw.subagents).map(child => ({ name: name(child), label: text(child.label), description: text(child.description) })),
    permission: policy(raw.permission), rule_sections: ruleSections(messages),
  };
}
