import path from "node:path";
import type { DeviceExecOutcome } from "@anywhere-x/engine-sdk";

// The working directory is passed separately through Device.exec. Only fixed,
// repository-relative paths become shell arguments.
const SCRIPT = String.raw`
set -o pipefail
shopt -s nullglob dotglob
for directory in .agents .agents/rules .agents/skills .agents/agents; do
  [[ ! -L "$directory" ]] || exit 1
  [[ ! -d "$directory" || ( -r "$directory" && -x "$directory" ) ]] || exit 1
done
emit() {
  [[ ! -L "$1" ]] || exit 1
  [[ -f "$1" ]] || return 0
  printf '%s\0' "$1"
  command base64 < "$1" | command tr -d '\n' || exit 1
  printf '\0'
}
printf 'workspace-resources-v1\0'
emit AGENTS.md
emit .agents/mcp.json
for file in .agents/rules/*.md .agents/rules/*.mdc .agents/agents/*.md; do
  emit "$file"
done
for skill in .agents/skills/*; do
  [[ ! -L "$skill" ]] || exit 1
  [[ -d "$skill" ]] || continue
  [[ -x "$skill" ]] || exit 1
  emit "$skill/SKILL.md"
done
printf '\0'
`;
const COMMAND = "bash -p -c '" + SCRIPT.replaceAll("'", "'\\''") + "'";

const RESOURCE_PATH = /^(?:AGENTS\.md|\.agents\/(?:mcp\.json|rules\/[^/\\]+\.mdc?|agents\/[^/\\]+\.md|skills\/[^/\\]+\/SKILL\.md))$/;
const SNAPSHOT_TIMEOUT_MS = 2_000;

export async function readProjectResourceSnapshot(
  device: { exec(command: string, options: { cwd: string; timeoutMs: number }): Promise<DeviceExecOutcome> },
  root: string,
) {
  try {
    const receipt = await device.exec(COMMAND, { cwd: root, timeoutMs: SNAPSHOT_TIMEOUT_MS });
    if (receipt.exit_code !== 0 || receipt.timed_out || receipt.truncated) return;
    const [header, ...records] = receipt.output.split("\0");
    if (header !== "workspace-resources-v1" || records.pop() !== "" || records.pop() !== "" || records.length % 2) return;

    const contents = new Map<string, string>();
    const directories = new Map<string, Array<{ name: string; type: string }>>();
    for (let index = 0; index < records.length; index += 2) {
      const [file, encoded] = [records[index], records[index + 1]];
      if (!RESOURCE_PATH.test(file) || file.includes("\uFFFD")) return;
      const absolute = path.posix.join(root, file);
      const bytes = Buffer.from(encoded, "base64");
      if (contents.has(absolute) || bytes.toString("base64") !== encoded) return;
      contents.set(absolute, new TextDecoder().decode(bytes));

      const parent = path.posix.dirname(absolute);
      const skill = file.startsWith(".agents/skills/");
      const directory = skill ? path.posix.dirname(parent) : parent;
      const entry = { name: path.posix.basename(skill ? parent : absolute), type: skill ? "dir" : "file" };
      const entries = directories.get(directory);
      if (entries) entries.push(entry);
      else directories.set(directory, [entry]);
    }
    for (const entries of directories.values()) entries.sort((a, b) => a.name.localeCompare(b.name));
    return {
      read: async (file: string) => contents.get(file) ?? null,
      entries: async (dir: string) => directories.get(dir) ?? [],
    };
  } catch { return; }
}
