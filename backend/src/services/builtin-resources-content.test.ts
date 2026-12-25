/**
  * Gate on product built-in resource copy.
 *
  * The seed content (app/backend/builtin-skills, builtin-subagents) ships with the product to every user and is
  * end-user documentation — it must not contain development-only paths or wording: the dev-stack data root
  * (~/.anywhere-code-dev) and dev configs (config/product-dev.yaml, config/desktop-dev.yaml)
  * belong to the developer's machine only, and writing them into built-in copy points production users at nonexistent directories.
 */
import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import {
  packagedBuiltinSkillsDir,
  packagedBuiltinSubagentsDir,
} from "./resource-paths";

/** Development-only markers: any hit is a violation. */
const DEV_ONLY_MARKERS = ["anywhere-code-dev", "product-dev.yaml", "desktop-dev.yaml", "开发环境"];

/** Find development-only markers in one piece of built-in copy, returning `<relative path>: <marker>` entries. */
function findDevOnlyMarkers(rel: string, text: string): string[] {
  return DEV_ONLY_MARKERS.filter((marker) => text.includes(marker)).map(
    (marker) => `${rel}: ${marker}`,
  );
}

/** Recursively list every file under a directory (an empty list when it does not exist). */
function listFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

describe("gate on product built-in resource copy", () => {
  it("the built-in skill and subagent seeds contain no development-only markers", () => {
    const violations: string[] = [];
    for (const root of [packagedBuiltinSkillsDir(), packagedBuiltinSubagentsDir()]) {
      for (const file of listFiles(root)) {
        violations.push(
          ...findDevOnlyMarkers(path.relative(root, file), fs.readFileSync(file, "utf-8")),
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it("the shipped Worker definition contains no Chinese text", () => {
    const file = path.join(packagedBuiltinSubagentsDir(), "worker.md");
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/\p{Script=Han}/u);
  });

  it("the detection function recognizes development-only markers", () => {
    expect(
      findDevOnlyMarkers(
        "register-subagent.md",
                        "| Global product-managed | `~/.anywhere-code/product/subagents/<name>.md`（开发环境：`~/.anywhere-code-dev/product/subagents/<name>.md`） |",
      ),
            ).toEqual(["register-subagent.md: anywhere-code-dev", "register-subagent.md: 开发环境"]);
  });
});
