import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/styles/common.css", import.meta.url), "utf8");

test("探索组形成时不对横纵布局重排播放 FLIP，条目进出只走纵向", () => {
  assert.match(css, /\.exp-move\s*\{\s*transition:\s*none;/);
  assert.doesNotMatch(css, /:has\([^)]*\)\s+\.exp-move/);
  assert.match(css, /\.exp-enter-from\s*\{[^}]*translateY\(100%\)/);
  assert.match(css, /\.exp-leave-to\s*\{[^}]*height:\s*0 !important/);
  assert.doesNotMatch(css, /\.exp-leave-active\s*\{[^}]*position:\s*absolute/);
  assert.match(css, /\.exploration-slots:has\(\.exp-enter-active\),[\s\S]*?overflow:\s*clip;/);
});
