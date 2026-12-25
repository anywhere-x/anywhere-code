import assert from "node:assert/strict";
import test from "node:test";
import { parseEmbeddedFileLocation } from "../src/utils/markdownShow";
import { encodeFileLink, parseFileHref } from "../src/utils/markdownLinks";

test("show shares Markdown file links and decodes the declared device and path exactly once", () => {
  const link = encodeFileLink("remote", "/demo/中文 space(1)#%.html", "效果图");
  assert.deepEqual(parseEmbeddedFileLocation(link), {deviceId:"remote",path:"/demo/中文 space(1)#%.html"});
  const uri = "file://remote%20dev/demo/file.md:18?mode=preview#section";
  const normal = parseFileHref(uri)!;
  assert.deepEqual(parseEmbeddedFileLocation(uri), {deviceId:normal.deviceId,path:normal.path});
  assert.deepEqual(parseEmbeddedFileLocation("[report](" + uri + ")"), {deviceId:normal.deviceId,path:normal.path});
});

test("show retains old explicit locators without treating literal percent escapes as URLs", () => {
  assert.deepEqual(parseEmbeddedFileLocation(" [remote]::/demo/100%20.md "), {deviceId:"remote",path:"/demo/100%20.md"});
});

test("show rejects ambiguous, device-less, directory and non-file references", () => {
  for (const text of ["", "/demo/a.md", "file:///demo/a.md", "[report](file:///demo/a.md)",
    "[folder](file://remote/demo/)", "[web](https://example.com/a.md)", "[bad](javascript:alert(1))",
    "[a](file://remote/a.md)\n[b](file://remote/b.md)", "prefix [a](file://remote/a.md)",
    "[remote]::relative.md", "[remote]::", "[]::/demo/a.md",
  ]) assert.equal(parseEmbeddedFileLocation(text), null, text);
});
