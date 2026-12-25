import assert from "node:assert/strict";
import test from "node:test";
import {
  extractAtomicTokens,
  extractFileRefs,
  extractContentRefs,
  encodeContentPayload,
  parseContentPayload,
  parseEditorContent,
} from "../src/utils/editorParser.ts";

// 统一标记：[name](file://deviceId:path) 文件链接（现行），
// @file[deviceId:filename:path]（旧标记，仅兼容解析），@skill[name] / @cmd[compact]。

test("extractFileRefs 解析文件链接（现行格式，目录=尾斜杠）", () => {
  const refs = extractFileRefs(
    "看 [a.py](file://local/tmp/a.py) 和 [charts](file://local/tmp/charts/)",
  );
  assert.equal(refs.length, 2);
  assert.equal(refs[0].deviceId, "local");
  assert.equal(refs[0].filename, "a.py");
  assert.equal(refs[0].path, "/tmp/a.py");
  assert.equal(refs[0].isDir, false);
  assert.equal(refs[0].raw, "[a.py](file://local/tmp/a.py)");
  assert.equal(refs[1].isDir, true);
  assert.equal(refs[1].path, "/tmp/charts");
});

test("extractFileRefs 兼容旧 @file 标记（|dir 归一为 isDir）", () => {
  const refs = extractFileRefs(
    "看 @file[local:a.py:/tmp/a.py] 和 @file[local:charts|dir:/tmp/charts]",
  );
  assert.equal(refs.length, 2);
  assert.equal(refs[0].filename, "a.py");
  assert.equal(refs[0].isDir, false);
  assert.equal(refs[1].filename, "charts");
  assert.equal(refs[1].isDir, true);
});

test("extractFileRefs 新旧混排按位置升序", () => {
  const refs = extractFileRefs(
    "先 [a.py](file://local/tmp/a.py) 再 @file[dev-2:b.txt:/tmp/b.txt]",
  );
  assert.equal(refs.length, 2);
  assert.ok(refs[0].from < refs[1].from);
  assert.equal(refs[0].deviceId, "local");
  assert.equal(refs[1].deviceId, "dev-2");
});

test("extractAtomicTokens 文件块携带 isDir（新旧同构）", () => {
  const tokens = extractAtomicTokens("[a.py](file://local/tmp/a.py) @file[local:c|dir:/c]");
  const fileTokens = tokens.filter((t) => t.kind === "file");
  assert.equal(fileTokens.length, 2);
  assert.deepEqual(fileTokens[0].block, {
    type: "file",
    location: { deviceId: "local", filename: "a.py", path: "/tmp/a.py", isDir: false },
  });
  assert.deepEqual(fileTokens[1].block, {
    type: "file",
    location: { deviceId: "local", filename: "c", path: "/c", isDir: true },
  });
});

test("extractFileRefs 解析三段 deviceId:filename:path", () => {
  const refs = extractFileRefs(
    "看 @file[local:a.py:/tmp/a.py] 和 @file[dev-2:b.txt:/tmp/b.txt]",
  );
  assert.equal(refs.length, 2);
  assert.equal(refs[0].deviceId, "local");
  assert.equal(refs[0].filename, "a.py");
  assert.equal(refs[0].path, "/tmp/a.py");
  assert.equal(refs[1].deviceId, "dev-2");
  assert.equal(refs[1].path, "/tmp/b.txt");
  assert.equal(refs[0].raw, "@file[local:a.py:/tmp/a.py]");
});

test("extractFileRefs 空文本与偏移", () => {
  assert.deepEqual(extractFileRefs(""), []);
  const refs = extractFileRefs("a@file[local:x.py:/x]b");
  assert.equal(refs[0].from, 1);
  assert.equal(refs[0].to, 1 + refs[0].raw.length);
});

test("parseEditorContent 文件引用留在正文", () => {
  const r = parseEditorContent("看一下 @file[local:a.py:/a.py] 这个文件");
  assert.equal(r.command, null);
  assert.deepEqual(r.content, [
    { type: "text", text: "看一下 @file[local:a.py:/a.py] 这个文件" },
  ]);
});

test("parseEditorContent 识别 @cmd，content 原样保留 token", () => {
  const compact = parseEditorContent("@cmd[compact] 分析代码");
  assert.deepEqual(compact.command, { kind: "compact", instruction: "分析代码" });
  assert.equal(compact.commandText, "/compact");
  assert.equal(compact.bodyText, "分析代码");
  assert.deepEqual(compact.content, [{ type: "text", text: "@cmd[compact] 分析代码" }]);

  const clearText = parseEditorContent("@cmd[clear]");
  assert.equal(clearText.command, null);
  assert.equal(clearText.bodyText, "@cmd[clear]");
  assert.deepEqual(clearText.content, [{ type: "text", text: "@cmd[clear]" }]);
  assert.deepEqual(extractAtomicTokens("@cmd[clear]"), []);

  const mixed = parseEditorContent(
    "@cmd[compact] 用 @skill[git-workflow] 看 @file[local:a.py:/a.py]",
  );
  assert.deepEqual(mixed.command, { kind: "compact", instruction: "用 @skill[git-workflow] 看 @file[local:a.py:/a.py]" });
  assert.deepEqual(mixed.content, [
    {
      type: "text",
      text: "@cmd[compact] 用 @skill[git-workflow] 看 @file[local:a.py:/a.py]",
    },
  ]);
});

test("正文任意位置的压缩命令保留前后 instruction 与原始编辑内容", () => {
  for (const [source, instruction] of [
    ["压缩ba @cmd[compact]", "压缩ba"],
    ["保留前文 @cmd[compact] 和后文", "保留前文  和后文"],
    ["前段\n\n@cmd[compact]\n\n后段", "前段\n\n\n\n后段"],
    ["前@cmd[compact]后", "前后"],
    ["@skill[review] 前 @cmd[compact] 后", "@skill[review] 前  后"],
    ["  @cmd[compact]  ", ""],
    ["前 @cmd[compact] 中 @cmd[compact] 后", "前  中  后"],
  ]) {
    const parsed = parseEditorContent(source);
    assert.deepEqual(parsed.command, { kind: "compact", instruction }, source);
    assert.equal(parsed.bodyText, instruction, source);
    assert.deepEqual(parsed.content, [{ type: "text", text: source }], "editing retains exact source");
  }
});

test("代码、附件与引用内部的伪压缩 token 不执行", () => {
  const content = encodeContentPayload({ text: 'selected @cmd[compact] "quoted"\nnext' });
  const literals = [
    "`@cmd[compact]`",
    "``example ` @cmd[compact]``",
    "```text\n@cmd[compact]\n```",
    "~~~\n@cmd[compact]\n~~~",
    "```\n@cmd[compact]", // unfinished fence remains code
    "    @cmd[compact]",
    "\t@cmd[compact]",
    "> ```\n> @cmd[compact]\n> ```",
    "@skill[example @cmd[compact]]",
    '@element[button "@cmd[compact]"]',
    `@content[remote:/tmp/selected.md:${content}]`,
    "@file[local:example:/tmp/@cmd[compact]]",
    "[example](file://local/tmp/@cmd[compact])",
    "[@cmd[compact]](file://local/tmp/example.txt)",
    "![@cmd[compact]](file://local/tmp/example.png)",
  ];
  for (const source of literals) {
    const parsed = parseEditorContent(source);
    assert.equal(parsed.command, null, source);
    assert.equal(parsed.bodyText, source, source);
    const mixed = `正文 @cmd[compact] 后文\n\n${source}`;
    const instruction = `正文  后文\n\n${source}`;
    assert.deepEqual(parseEditorContent(mixed).command, { kind: "compact", instruction }, mixed);
    assert.equal(parseEditorContent(mixed).bodyText, instruction, mixed);
  }
});

test("parseEditorContent 纯文本与空文本", () => {
  const plain = parseEditorContent("普通消息");
  assert.equal(plain.command, null);
  assert.equal(plain.commandText, "");
  assert.deepEqual(plain.content, [{ type: "text", text: "普通消息" }]);

  const empty = parseEditorContent("");
  assert.equal(empty.command, null);
  assert.deepEqual(empty.content, []);
});

test("内容引用完整保留括号、引号、换行及字面反斜杠，嵌套标记只属于外层引用", () => {
  const text = 'array[0] "quoted"\n字面 \\n 与 \\\\path @skill[inside]';
  const payload = encodeContentPayload({ text });
  assert.ok(payload);
  assert.deepEqual(parseContentPayload(payload), { text });
  const raw = `@content[remote:/tmp/note.md:${payload}]`;
  const source = `${raw} @skill[outside]`;
  const refs = extractContentRefs(source);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].raw, raw);
  assert.equal(refs[0].contentText, text);
  const tokens = extractAtomicTokens(source);
  assert.deepEqual(tokens.map(token => token.kind), ["content", "skill"]);
  assert.equal(tokens[0].raw, raw);
  assert.equal(tokens[1].from, raw.length + 1);
});

test("相邻内容引用分别解析，非法行列与跨行标记保持普通文本", () => {
  const source = '@content[remote:/a:L1] @content[remote:/b:L2:C3-L4:C5]';
  assert.deepEqual(extractContentRefs(source).map(ref => ref.path), ["/a", "/b"]);
  for (const payload of ["L0", "L3-L2", "L2:C5-L2:C1", "L9007199254740992"]) {
    assert.equal(parseContentPayload(payload), null);
    assert.deepEqual(extractAtomicTokens(`@content[remote:/a:${payload}]`), []);
  }
  assert.deepEqual(extractAtomicTokens('@skill[first\nsecond]'), []);
  assert.deepEqual(extractAtomicTokens('@content[remote:/a:#"first\nsecond"]'), []);
  assert.deepEqual(extractAtomicTokens('@content[remote:/a:#"' + '\\'.repeat(1000)), [], 'truncated streaming payload does not form a reference');
});
