import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  LOG_GENERATIONS,
  LOG_MAX_BYTES,
  applyRotation,
  applyRotationSync,
  shouldRotate,
} from "../src/log-rotate";

/**desktop.log 大小轮转：达到阈值即轮转，旧代依次后移、最老一代被清掉，磁盘占用有界。 */
describe("shouldRotate", () => {
  it("未达阈值不轮转，达到阈值即轮转", () => {
    assert.equal(shouldRotate(0), false);
    assert.equal(shouldRotate(LOG_MAX_BYTES - 1), false);
    assert.equal(shouldRotate(LOG_MAX_BYTES), true);
    assert.equal(shouldRotate(LOG_MAX_BYTES * 3), true);
  });
});

function tmpLogFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-log-rotate-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "desktop.log");
}

function write(file: string, content: string): void {
  fs.writeFileSync(file, content);
}

describe("applyRotation", () => {
  it("当前文件成为最新一代，已有的旧日志整体后移一代", async () => {
    const file = tmpLogFile();
    write(file, "cur");
    write(`${file}.1`, "old1");
    write(`${file}.2`, "old2");

    await applyRotation(file, LOG_GENERATIONS);

    assert.equal(fs.existsSync(file), false); // 当前已被改名入库
    assert.equal(fs.readFileSync(`${file}.1`, "utf-8"), "cur");
    assert.equal(fs.readFileSync(`${file}.2`, "utf-8"), "old1");
    assert.equal(fs.readFileSync(`${file}.3`, "utf-8"), "old2");
  });

  it("轮转后保留的日志代数有界，缺口处留下的陈旧旧日志也会被清掉", async () => {
    const file = tmpLogFile();
    write(file, "cur");
    // A gap in the history, as after a manual cleanup: the oldest slot still holds a log, the slot below it is empty.
    for (let index = 1; index < LOG_GENERATIONS - 1; index++) write(`${file}.${index}`, `old${index}`);
    write(`${file}.${LOG_GENERATIONS}`, "stale-oldest");

    await applyRotation(file, LOG_GENERATIONS);

    const survivors = fs.readdirSync(path.dirname(file)).map(name => fs.readFileSync(path.join(path.dirname(file), name), "utf-8"));
    assert.ok(survivors.length <= LOG_GENERATIONS, `one rotation never leaves more than the retained generations behind, got ${survivors.length}`);
    assert.equal(survivors.includes("stale-oldest"), false, "a stale log in the last slot is not left behind as an orphan");
    assert.equal(fs.readFileSync(`${file}.1`, "utf-8"), "cur");
  });

  it("历史不存在时跳过（ENOENT 容错），当前仍轮转为最新一代", async () => {
    const file = tmpLogFile();
    write(file, "cur");
    await applyRotation(file, LOG_GENERATIONS);
    assert.equal(fs.readFileSync(`${file}.1`, "utf-8"), "cur");
    assert.equal(fs.readdirSync(path.dirname(file)).length, 1);
  });
});

describe("applyRotationSync", () => {
  it("同步路径同样完成整链改名", () => {
    const file = tmpLogFile();
    write(file, "cur");
    write(`${file}.1`, "old1");
    applyRotationSync(file, LOG_GENERATIONS);
    assert.equal(fs.readFileSync(`${file}.1`, "utf-8"), "cur");
    assert.equal(fs.readFileSync(`${file}.2`, "utf-8"), "old1");
    assert.equal(fs.readdirSync(path.dirname(file)).length, 2);
  });
});
