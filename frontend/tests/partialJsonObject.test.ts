/**
 * 部分 JSON 解析器用例：以共享语料为唯一契约（前后端同一份行为对照）。
 *
 * 语料 `tests/fixtures/partial_json_corpus.json` 的四族覆盖：
 * 1. **完整性**——完整对象只在闭括号后给 `value`，截断文本 `complete=false`；
 * 2. **路径与转义**——转义、unicode、嵌套对象、数组路径（path 含下标）；
 * 3. **不完整键**——未闭键绝不暴露无归属值；
 * 4. **跨片段截断**——字符串/数字/嵌套/逗号续写的前缀推进。
 *
 * 解析语义只在前端存在一处；引擎侧只锁「语料在场 + 解析器不在」。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parsePartialJsonObject } from "../src/utils/partialJsonObject.ts";

interface CorpusField {
  path: Array<string | number>;
  value_kind: string;
  complete: boolean;
  value: unknown;
}

interface CorpusCase {
  name: string;
  family: string;
  text: string;
  complete: boolean;
  value: Record<string, unknown> | null;
  fields: CorpusField[];
}

interface Corpus {
  cases: CorpusCase[];
}

function loadCorpus(): Corpus {
  // 语料是产品侧数据，随仓放在 frontend/tests/fixtures（`app/` 层已拍平，旧路径少一级）。
  const candidates = [
    fileURLToPath(new URL("fixtures/partial_json_corpus.json", import.meta.url)),
    path.resolve(process.cwd(), "tests/fixtures/partial_json_corpus.json"),
    path.resolve(process.cwd(), "fixtures/partial_json_corpus.json"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  assert.ok(found, `corpus not found; tried: ${candidates.join(", ")}`);
  return JSON.parse(readFileSync(found as string, "utf8")) as Corpus;
}

const corpus = loadCorpus();

test("共享语料覆盖四族行为（完整性 / 路径与转义 / 不完整键 / 跨片段截断）", () => {
  const families = new Set(corpus.cases.map((entry) => entry.family));
  for (const required of ["complete", "escape", "nested", "array", "incomplete_key", "truncated"]) {
    assert.ok(families.has(required), `语料缺行为族：${required}`);
  }
  assert.ok(corpus.cases.length >= 16, `语料样本过少：${corpus.cases.length}`);
});

for (const entry of corpus.cases) {
  test(`解析器与语料逐条一致：${entry.name}`, () => {
    const parsed = parsePartialJsonObject(entry.text);
    assert.equal(parsed.complete, entry.complete, "完整性判定不等");
    assert.deepEqual(parsed.value, entry.value, "完整值不等");
    assert.deepEqual(
      parsed.fields.map((field) => ({
        path: field.path,
        value_kind: field.value_kind,
        complete: field.complete,
        value: field.value,
      })),
      entry.fields,
      "字段前缀序列不等（路径 / 类型 / 完整性 / 值）",
    );
  });
}

test("任意切分点：完整对象的每个真前缀都不谎报 complete", () => {
  const text = '{"file_path":"/tmp/a.py","content":"abc"}';
  for (let cut = 0; cut <= text.length; cut += 1) {
    const parsed = parsePartialJsonObject(text.slice(0, cut));
    if (cut < text.length) {
      assert.equal(parsed.complete, false, `前缀 ${cut} 不应判完整`);
      assert.equal(parsed.value, null);
    } else {
      assert.equal(parsed.complete, true);
    }
  }
});

test("大参数流式：逐字符累积的前缀解析不丢已到字段", () => {
  const text = '{"file_path":"/tmp/big.txt","content":"abcdefghij"}';
  let previousFields = 0;
  for (let cut = 1; cut <= text.length; cut += 1) {
    const parsed = parsePartialJsonObject(text.slice(0, cut));
    assert.ok(
      parsed.fields.length >= previousFields,
      `前缀 ${cut} 字段数回退（${parsed.fields.length} < ${previousFields}）`,
    );
    previousFields = parsed.fields.length;
  }
  const final = parsePartialJsonObject(text);
  assert.equal(final.fields[0].path.join("."), "file_path");
  assert.equal(final.value?.file_path, "/tmp/big.txt");
  assert.equal(final.value?.content, "abcdefghij");
});
