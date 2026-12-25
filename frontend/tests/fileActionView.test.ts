import assert from "node:assert/strict";
import test from "node:test";

import {
  fileActionFromTool, fileActionsFromTool,
  isFailedStatus,
  parseUnifiedDiffHunks,
  preparingFileActionFromFields,
  tailCanonicalRows,
} from "../src/utils/fileActionView.ts";

// ---- isFailedStatus ----

test("失败态仅 error/interrupted，成功与中间态否", () => {
  assert.equal(isFailedStatus("error"), true);
  assert.equal(isFailedStatus("interrupted"), true);
  assert.equal(isFailedStatus("done"), false);
  assert.equal(isFailedStatus("running"), false);
  assert.equal(isFailedStatus("preparing"), false);
  assert.equal(isFailedStatus("blocked"), false);
});

test("文件卡直接保留后端 canonical context/add/remove rows", () => {
  const result = tailCanonicalRows(
    [
      {
        header: "@@",
        rows: [
          { type: "context", text: "same" },
          { type: "remove", text: "old" },
          { type: "add", text: "new" },
        ],
      },
    ],
    50,
    2_000,
  );

  assert.deepEqual(result, {
    rows: [
      { type: "context", text: "same", key: "0:0", lineNumber: 1 },
      { type: "remove", text: "old", key: "0:1", lineNumber: 2 },
      { type: "add", text: "new", key: "0:2", lineNumber: 3 },
    ],
    totalRows: 3,
  });
});

test("canonical rows 只截断展示文本，不重新计算 diff", () => {
  const result = tailCanonicalRows(
    [
      {
        header: null,
        rows: [
          { type: "add", text: "123456" },
          { type: "context", text: "tail" },
        ],
      },
    ],
    1,
    4,
  );

  assert.deepEqual(result, {
    rows: [
      { type: "context", text: "tail", key: "0:1", lineNumber: 2 },
    ],
    totalRows: 2,
  });
});

test("默认不插入 hunk 标题，多 hunk 仅展示内容行", () => {
  const result = tailCanonicalRows(
    [
      {
        header: null,
        rows: [
          { type: "remove", text: "first-old" },
          { type: "add", text: "first-new" },
        ],
      },
      {
        header: null,
        rows: [
          { type: "remove", text: "second-old" },
          { type: "add", text: "second-new" },
        ],
      },
    ],
    50,
    2_000,
  );

  assert.deepEqual(result, {
    rows: [
      { type: "remove", text: "first-old", key: "0:0", lineNumber: 1 },
      { type: "add", text: "first-new", key: "0:1", lineNumber: 2 },
      { type: "remove", text: "second-old", key: "1:0", lineNumber: 3 },
      { type: "add", text: "second-new", key: "1:1", lineNumber: 4 },
    ],
    totalRows: 4,
  });
});

test("显式开启 showHunkHeadings 时插入「第 N 处变更」", () => {
  const result = tailCanonicalRows(
    [
      {
        header: null,
        rows: [
          { type: "remove", text: "first-old" },
          { type: "add", text: "first-new" },
        ],
      },
      {
        header: "section two",
        rows: [
          { type: "remove", text: "second-old" },
          { type: "add", text: "second-new" },
        ],
      },
    ],
    50,
    2_000,
    true,
  );

  assert.deepEqual(result, {
    rows: [
      {
        type: "separator",
        text: "第 1 处变更",
        key: "hunk:0",
        lineNumber: null,
      },
      { type: "remove", text: "first-old", key: "0:0", lineNumber: 1 },
      { type: "add", text: "first-new", key: "0:1", lineNumber: 2 },
      {
        type: "separator",
        text: "第 2 处变更 · section two",
        key: "hunk:1",
        lineNumber: null,
      },
      { type: "remove", text: "second-old", key: "1:0", lineNumber: 3 },
      { type: "add", text: "second-new", key: "1:1", lineNumber: 4 },
    ],
    totalRows: 4,
  });
});

test("流式 canonical row 保留 partial 标记和稳定 key", () => {
  const result = tailCanonicalRows(
    [
      {
        header: "@@",
        rows: [{ type: "add", text: "正在生成", partial: true }],
      },
    ],
    50,
    2_000,
  );

  assert.deepEqual(result.rows, [
    {
      type: "add",
      text: "正在生成",
      partial: true,
      key: "0:0",
      lineNumber: 1,
    },
  ]);
});

test("Edit 准备态把 old/new 机械映射为 remove/add 行", () => {
  const prepared = preparingFileActionFromFields("Edit", [
    { path: ["file_path"], state: "complete", redacted: false, value: "/tmp/a.ts" },
    { path: ["old_string"], state: "complete", redacted: false, value: "old 1\nold 2" },
    { path: ["new_string"], state: "streaming", redacted: false, value: "new 1\nnew 2" },
  ]);
  assert.equal(prepared.filePath, "/tmp/a.ts");
  assert.equal(prepared.operation, "update");
  assert.deepEqual(prepared.rows, [
    { type: "remove", text: "old 1" },
    { type: "remove", text: "old 2" },
    { type: "add", text: "new 1" },
    { type: "add", text: "new 2", partial: true },
  ]);
});

test("Write 准备态只把 content 映射为 add 行", () => {
  const prepared = preparingFileActionFromFields("Write", [
    { path: ["file_path"], state: "streaming", redacted: false, value: "src/new.ts" },
    { path: ["content"], state: "streaming", redacted: false, value: "第一行\n第二行" },
  ]);
  assert.equal(prepared.operation, "add");
  assert.deepEqual(prepared.rows, [
    { type: "add", text: "第一行" },
    { type: "add", text: "第二行", partial: true },
  ]);
});

test("准备态尾换行不制造空白行，且完整行不标 partial", () => {
  const write = preparingFileActionFromFields("Write", [
    { path: ["content"], state: "streaming", redacted: false, value: "new\n" },
  ]);
  const edit = preparingFileActionFromFields("Edit", [
    { path: ["old_string"], state: "complete", redacted: false, value: "old\n" },
    { path: ["new_string"], state: "streaming", redacted: false, value: "new\n" },
  ]);

  assert.deepEqual(write.rows, [{ type: "add", text: "new" }]);
  assert.deepEqual(edit.rows, [
    { type: "remove", text: "old" },
    { type: "add", text: "new" },
  ]);
});

test("非 Write/Edit 不产生临时 File Action", () => {
  assert.equal(preparingFileActionFromFields("Read", []), null);
});

test("引擎 unified diff 解析成内容行：块头不进展示行，空块丢弃", () => {
  const hunks = parseUnifiedDiffHunks([
    "@@ -1,3 +1,4 @@",
    " same",
    "-old one",
    "+new one",
    "+new two",
    "",
    "@@ -20,2 +21,2 @@ function demo() {",
    "-tail old",
    "+tail new",
    "",
  ].join("\n"));
  assert.deepEqual(hunks, [
    {
      header: null,
      rows: [
        { type: "context", text: "same" },
        { type: "remove", text: "old one" },
        { type: "add", text: "new one" },
        { type: "add", text: "new two" },
      ],
    },
    {
      header: null,
      rows: [
        { type: "remove", text: "tail old" },
        { type: "add", text: "tail new" },
      ],
    },
  ]);
});

test("diff 解析：CRLF 行尾不残留 \\r，无 diff 语法或纯注释行不产生行", () => {
  assert.deepEqual(parseUnifiedDiffHunks("@@ -1 +1 @@\r\n-a\r\n+b\r\n"), [
    { header: null, rows: [{ type: "remove", text: "a" }, { type: "add", text: "b" }] },
  ]);
  assert.deepEqual(parseUnifiedDiffHunks("@@ -1 +1 @@\n\\ No newline at end of file\n"), []);
  assert.deepEqual(parseUnifiedDiffHunks(""), []);
});

// ---- 工具条目 → 卡片入参（实时计划行 / 终态真实差异） ----

test("实时输出：用 old/new 文本当整块减行与加行，不做实时 diff", () => {
  const live = fileActionFromTool({
    toolName: "Edit",
    callId: "call-1",
    arguments: '{"path":"src/a.ts","old_text":"old one\\nold two","new_text":"new o',
    status: "dispatched",
  });
  assert.equal(live.status, "running");
  assert.equal(live.phase, "generating");
  assert.equal(live.filePath, "src/a.ts");
  assert.equal(live.fileName, "a.ts");
  assert.equal(live.operation, "update");
  assert.equal(live.patch?.planned, true);
  assert.deepEqual(live.patch?.files[0].hunks[0].rows, [
    { type: "remove", text: "old one" },
    { type: "remove", text: "old two" },
    { type: "add", text: "new o", partial: true },
  ]);
  assert.equal(live.patch?.addedLines, 1);
  assert.equal(live.patch?.removedLines, 2);
});

test("实时输出：旧字段名（old_string/new_string）同样映射为减行与加行", () => {
  const live = fileActionFromTool({
    toolName: "Edit",
    arguments: { file_path: "src/b.ts", old_string: "before", new_string: "after" },
    status: "dispatched",
  });
  assert.deepEqual(live.patch?.files[0].hunks[0].rows, [
    { type: "remove", text: "before" },
    { type: "add", text: "after" },
  ]);
  assert.equal(live.patch?.planned, true);
});

test("Write 实时输出只把 content 当加行，且标题口径是写入", () => {
  const live = fileActionFromTool({
    toolName: "Write",
    arguments: '{"path":"src/new.ts","content":"line 1\\nline 2\\n',
    status: "dispatched",
  });
  assert.equal(live.operation, "add");
  assert.equal(live.patch?.addedLines, 2);
  assert.equal(live.patch?.removedLines, 0);
  assert.equal(live.patch?.planned, true);
});

test("工具完成：真实 diff 与真实增删行数来自引擎声明，计划行让位", () => {
  const done = fileActionFromTool({
    toolName: "Edit",
    callId: "call-9",
    arguments: { path: "src/a.ts", old_text: "old", new_text: "new" },
    status: "completed",
    result: "edited",
    fileChange: {
      path: "src/a.ts",
      change: "modified",
      added: 1,
      removed: 1,
      patch: "@@ -1,3 +1,3 @@\n shared\n-old\n+new\n",
      patch_truncated: false,
    },
  });
  assert.equal(done.status, "done");
  assert.equal(done.phase, "");
  assert.equal(done.applicationState, "applied");
  assert.equal(done.patch?.planned, false);
  assert.equal(done.patch?.addedLines, 1);
  assert.equal(done.patch?.removedLines, 1);
  assert.deepEqual(done.patch?.files[0].hunks[0].rows, [
    { type: "context", text: "shared" },
    { type: "remove", text: "old" },
    { type: "add", text: "new" },
  ]);
});

test("完整的实际 diff 可以补足引擎未声明的行数", () => {
  const done = fileActionFromTool({
    toolName: "Write",
    arguments: { path: "src/new.ts", content: "a\nb\n" },
    status: "completed",
    fileChange: {
      path: "src/new.ts",
      change: "created",
      added: null,
      removed: null,
      patch: "@@ -0,0 +1,2 @@\n+a\n+b\n",
      patch_truncated: false,
    },
  });
  assert.equal(done.operation, "add");
  assert.equal(done.patch?.addedLines, 2);
  assert.equal(done.patch?.removedLines, 0);
  assert.equal(done.patch?.files[0].operation, "add");
});

test("写失败（引擎无 file_change）：保留计划 diff，错误原因照常留给人看", () => {
  const failed = fileActionFromTool({
    toolName: "Edit",
    arguments: { path: "src/a.ts", old_text: "missing", new_text: "next" },
    status: "failed",
    result: "原文在文件里不存在",
  });
  assert.equal(failed.status, "error");
  assert.equal(failed.applicationState, "failed");
  assert.equal(failed.result, "原文在文件里不存在");
  assert.equal(failed.patch?.planned, true);
  assert.deepEqual(failed.patch?.files[0].hunks[0].rows, [
    { type: "remove", text: "missing" },
    { type: "add", text: "next" },
  ]);
});

test("被拒绝的调用落失败面并标已拒绝，而不是停在等待确认", () => {
  const denied = fileActionFromTool({
    toolName: "Write",
    arguments: { path: "src/a.ts", content: "x" },
    status: "denied",
    result: "用户拒绝",
  });
  assert.equal(denied.status, "error");
  assert.equal(denied.phase, "rejected");
  assert.equal(denied.applicationState, "failed");
});

test("打断的调用标结果未知，参数与 diff 仍在", () => {
  const interrupted = fileActionFromTool({
    toolName: "Edit",
    arguments: { path: "src/a.ts", old_text: "old", new_text: "new" },
    status: "interrupted",
  });
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.applicationState, "unknown");
  assert.equal(interrupted.patch?.planned, true);
});

test("工具完成：没有可展示的 patch 时仍显示引擎声明的非零计数", () => {
  const fixtures = [
    { toolName: "Write", added: 7, removed: 0, patch: "" },
    { toolName: "Edit", added: 0, removed: 2 },
    { toolName: "Edit", added: 7, removed: 2, patch: "@@ -1 +1 @@" },
  ];
  for (const { toolName, added, removed, patch } of fixtures) {
    const done = fileActionFromTool({
      toolName,
      status: "completed",
      arguments: { path: "src/a.ts", content: "planned", old_text: "old", new_text: "new" },
      fileChange: { path: "src/a.ts", change: "modified", added, removed, patch },
    });
    assert.deepEqual(done.patch, {
      files: [{
        path: "src/a.ts",
        operation: "update",
        addedLines: added,
        removedLines: removed,
        hunks: [],
        planned: false,
      }],
      addedLines: added,
      removedLines: removed,
      planned: false,
    });
  }
});

test("终态仅声明一侧行数且无 patch 时，保留已声明的计数", () => {
  const done = fileActionFromTool({
    toolName: "Edit",
    status: "completed",
    arguments: { path: "alias.ts", old_text: "planned old", new_text: "planned new" },
    fileChange: { path: "/workspace/target.ts", change: "modified", added: null, removed: 7 },
  });
  assert.equal(done.filePath, "/workspace/target.ts");
  assert.equal(done.fileName, "target.ts");
  assert.equal(done.patch?.planned, false);
  assert.equal(done.patch?.addedLines, null);
  assert.equal(done.patch?.removedLines, 7);
  assert.deepEqual(done.patch?.files[0].hunks, []);
});

test("超限无差异正文且没有总数时，不从计划参数填补计数", () => {
  const done = fileActionFromTool({
    toolName: "Write",
    status: "completed",
    arguments: { path: "target.ts", content: "planned\n" },
    fileChange: {
      path: "/workspace/target.ts", change: "modified", added: null, removed: null, patch: "",
    },
  });
  assert.equal(done.fileName, "target.ts");
  assert.equal(done.patch, null);
});

test("截断的实际 patch 只展示对应行，已声明的零仍然有效", () => {
  const done = fileActionFromTool({
    toolName: "Edit",
    status: "completed",
    fileChange: {
      path: "target.ts",
      change: "modified",
      added: null,
      removed: 0,
      patch: "@@ -1 +1 @@\n+partial",
      patch_truncated: true,
    },
  });
  assert.equal(done.patch?.addedLines, null);
  assert.equal(done.patch?.removedLines, 0);
  assert.equal(done.patch?.planned, false);
  assert.deepEqual(done.patch?.files[0].hunks[0].rows, [{ type: "add", text: "partial", partial: true }]);
});

test("预览行数上限只截断正文，已声明的实际计数保留", () => {
  const done = fileActionFromTool({
    toolName: "Write",
    status: "completed",
    fileChange: {
      path: "target.ts",
      change: "created",
      added: 1200,
      removed: 0,
      patch: "@@ -0,0 +1,520 @@\n" + Array.from({ length: 520 }, (_, i) => "+" + (i + 1)).join("\n"),
      patch_truncated: true,
    },
  });
  assert.ok(done.patch);
  const preview = tailCanonicalRows(done.patch.files[0].hunks, 500, 2000);
  assert.equal(done.patch.addedLines, 1200);
  assert.equal(preview.totalRows, 520);
  assert.equal(preview.rows.length, 500);
  assert.equal(preview.rows[0].text, "21");
  assert.equal(preview.rows.at(-1).partial, true);
});

test("Write 正文先到时有计划行，路径未闭合时更新文件名", () => {
  const first = '{"content":"first\\nsecond';
  const live = fileActionFromTool({ toolName: "Write", argumentsStreaming: true, arguments: first });
  assert.equal(live.fileName, "");
  assert.equal(live.patch?.addedLines, 2);
  const withPath = fileActionFromTool({
    toolName: "Write", argumentsStreaming: true, arguments: first + '","path":"src/late.ts',
  });
  assert.equal(withPath.fileName, "late.ts");
  assert.equal(withPath.phase, "generating");
  assert.equal(withPath.patch?.addedLines, 2);
  assert.equal(withPath.patch?.planned, true);
});

test("写入内容与原文一致：引擎声明无差异就不拿计划行充数", () => {
  const done = fileActionFromTool({
    toolName: "Write",
    arguments: { path: "src/a.ts", content: "same\n" },
    status: "completed",
    fileChange: {
      path: "src/a.ts",
      change: "modified",
      added: 0,
      removed: 0,
      patch: "",
      patch_truncated: false,
    },
  });
  assert.equal(done.status, "done");
  assert.equal(done.patch, null);
  assert.equal(done.operation, "update");
});

test('apply_patch: live JSON argument prefixes show target and +/- counts before completion', () => {
  const live = fileActionsFromTool({
    toolName: 'apply_patch',
    callId: 'live-patch',
    argumentsStreaming: true,
    arguments: '{"input":"*** Begin Patch\n*** Add File: src/live.ts\n+first\n+second',
  });
  assert.deepEqual(live.map(file => [file.fileName, file.patch?.addedLines, file.patch?.removedLines]), [
    ['live.ts', 2, 0],
  ]);
  assert.equal(live[0].phase, 'generating');
});

test('apply_patch: preview each target in order, without counting context or patch markers', () => {
  const input = '*** Begin Patch\r\n*** Add File: file://desk/src/新 文件.ts\r\n+first\r\n+\r\n'
    + '*** Update File: b.ts\r\n@@\r\n keep\r\n-before\r\n+after\r\n@@ anchor\r\n+part';
  const files = fileActionsFromTool({ toolName: 'apply_patch', callId: 'multi', arguments: input, argumentsStreaming: true });
  assert.deepEqual(files.map(f => [f.toolTitle, f.fileName, f.patch?.addedLines, f.patch?.removedLines]),
    [['创建文件', '新 文件.ts', 2, 0], ['编辑文件', 'b.ts', 2, 1]]);
  assert.equal(files[0].filePath, 'file://desk/src/新 文件.ts');
  assert.equal(files[1].phase, 'generating');
  assert.equal(files[1].patch?.planned, true);
  assert.deepEqual(files[1].patch?.files[0].hunks[0].rows.at(-1), { type: 'add', text: 'part', partial: true });
  const failed = fileActionsFromTool({ toolName: 'apply_patch', status: 'failed', arguments: { input: input + '\n*** End Patch' }, result: 'not applied' });
  assert.equal(failed.length, 2);
  assert.ok(failed.every(f => f.applicationState === 'failed' && f.patch?.planned));
});

test('apply_patch: a partial header falls back to the category word; delete counts only come from the receipt', () => {
  const snapshot = { toolName: 'apply_patch', title: 'Apply Patch', callId: 'del' };
  assert.equal(fileActionFromTool({ ...snapshot, argumentsStreaming: true, arguments: '*** Begin Patch\n*** D' }).toolTitle, '文件编辑');
  const args = { input: '*** Begin Patch\n*** Delete File: x\n*** End Patch' };
  const blocked = fileActionFromTool({ ...snapshot, status: 'awaitingApproval', arguments: args });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.toolTitle, '删除文件');
  assert.equal(blocked.fileName, 'x');
  assert.equal(blocked.patch, null);
  const done = fileActionFromTool({ ...snapshot, status: 'completed', arguments: args,
    fileChange: { path: '/real/x', change: 'deleted', added: 0, removed: 155, patch: '', patch_truncated: true } });
  assert.equal(done.patch?.removedLines, 155);
  assert.equal(done.filePath, '/real/x');
  assert.equal(done.patch?.planned, false);
});

test('apply_patch: a move streams both paths and edits, then individual receipts replace the plan', () => {
  const input = '*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: lib/new.ts\n-old\n+new\n*** Delete File: x\n*** End Patch';
  const draft = fileActionsFromTool({ toolName: 'apply_patch', arguments: input, argumentsStreaming: true });
  assert.deepEqual(draft.map(f => f.toolTitle), ['移动文件', '删除文件']);
  assert.equal(draft[0].fileName, 'old.ts → new.ts');
  assert.equal(draft[0].patch?.addedLines, 1);
  assert.equal(draft[0].patch?.removedLines, 1);
  const done = fileActionsFromTool({ toolName: 'apply_patch', arguments: { input }, status: 'failed', fileChanges: [
    { path: '/lib/new.ts', from_path: '/src/old.ts', outcome: 'completed', change: 'moved', added: 3, removed: 2, patch: '', patch_truncated: true },
    { path: '/x', change: 'deleted', outcome: 'failed', added: null, removed: null, patch: '', patch_truncated: true },
    { path: '/skip', change: 'created', outcome: 'skipped', added: null, removed: null, patch: '', patch_truncated: true },
  ] });
  assert.deepEqual(done.map(f => f.status), ['done', 'error', 'skipped']);
  assert.equal(done[0].patch?.planned, false);
  assert.equal(done[0].patch?.addedLines, 3);
  assert.equal(done[0].fileName, 'old.ts → new.ts');
  assert.equal(done[2].applicationState, null);
});

test('a confirmed rename with a lost edit receipt is not shown as a completed edit', () => {
  const [file] = fileActionsFromTool({ toolName: 'apply_patch', status: 'interrupted', fileChanges: [{
    path: 'b', from_path: 'a', change: 'moved', outcome: 'completed', edit_outcome: 'interrupted',
    added: null, removed: null, patch: '', patch_truncated: true,
  }] });
  assert.equal(file.status, 'interrupted');
  assert.equal(file.toolTitle, '已移动，编辑结果未知');
  assert.equal(file.patch, null);
});


test('apply_patch: Codex context-only chunks and indented markers never invent a second file', () => {
  const input = ' *** Begin Patch \r\n  *** Update File: dir/a b.ts  \r\n@@\r\n class A\r\n@@\r\n *** Delete File: literal\r\n-old\r\n+new\r\n *** End Patch \r\n';
  const files = fileActionsFromTool({ toolName: 'apply_patch', arguments: { input }, status: 'failed' });
  assert.deepEqual(files.map(f => f.filePath), ['dir/a b.ts']);
  assert.deepEqual(files[0].patch?.files[0].hunks[0].rows.map(r => r.text), ['class A', '*** Delete File: literal', 'old', 'new']);
});
