import { describe, expect, it } from "vitest";
import { splitMarkdownFrontmatter } from "./frontmatter";

describe("Markdown frontmatter newline contract", () => {
  for (const newline of ["\n", "\r\n"]) {
    it("accepts metadata and preserves body bytes for " + JSON.stringify(newline), () => {
      const body = "中文正文" + newline + "second line" + newline;
      const input = ["---", "name: worker", "description: 中文说明", "---", ""].join(newline) + body;
      expect(splitMarkdownFrontmatter(input)).toEqual({ data: { name: "worker", description: "中文说明" }, body });
    });
  }
  it("does not reinterpret missing or malformed delimiters as metadata", () => {
    for (const raw of ["body\n---\nname: hidden\n---\n", "--- invalid\r\nname: hidden\r\n---\r\n"]) {
      expect(splitMarkdownFrontmatter(raw)).toEqual({ data: null, body: raw, error: "YAML frontmatter is missing" });
    }
  });
});
