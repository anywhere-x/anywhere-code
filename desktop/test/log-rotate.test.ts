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
  rotationPlan,
  shouldRotate,
} from "../src/log-rotate";

/**desktop.log 大小轮转：阈值、代数计划与真实文件改名。 */
describe("shouldRotate", () => {
  it("10MB 阈值：未达不轮转，达到即轮转", () => {
    assert.equal(shouldRotate(LOG_MAX_BYTES - 1), false);
    assert.equal(shouldRotate(LOG_MAX_BYTES), true);
  });
});

describe("rotationPlan", () => {
  it("5 代计划：旧代前移、当前入库为 .1（按执行顺序）", () => {
    const plan = rotationPlan("/logs/desktop.log", LOG_GENERATIONS);
    assert.deepEqual(plan, [
      ["/logs/desktop.log.4", "/logs/desktop.log.5"],
      ["/logs/desktop.log.3", "/logs/desktop.log.4"],
      ["/logs/desktop.log.2", "/logs/desktop.log.3"],
      ["/logs/desktop.log.1", "/logs/desktop.log.2"],
      ["/logs/desktop.log", "/logs/desktop.log.1"],
    ]);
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
  it("当前文件入 .1，旧代依次后移，最老的 .5 被清掉", async () => {
    const file = tmpLogFile();
    write(file, "cur");
    write(`${file}.1`, "old1");
    write(`${file}.2`, "old2");
    write(`${file}.5`, "oldest-dropped");

    await applyRotation(file, LOG_GENERATIONS);

    assert.equal(fs.existsSync(file), false); // 当前已被改名入库
    assert.equal(fs.readFileSync(`${file}.1`, "utf-8"), "cur");
    assert.equal(fs.readFileSync(`${file}.2`, "utf-8"), "old1");
    assert.equal(fs.readFileSync(`${file}.3`, "utf-8"), "old2");
    assert.equal(fs.existsSync(`${file}.4`), false);
    assert.equal(fs.existsSync(`${file}.5`), false); // 最老代被清（.4 缺失不留孤儿）
  });

  it("历史不存在时跳过（ENOENT 容错），当前仍轮转到 .1", async () => {
    const file = tmpLogFile();
    write(file, "cur");
    await applyRotation(file, LOG_GENERATIONS);
    assert.equal(fs.readFileSync(`${file}.1`, "utf-8"), "cur");
    assert.equal(fs.existsSync(`${file}.2`), false);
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
  });
});
