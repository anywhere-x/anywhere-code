import assert from "node:assert/strict";
import test from "node:test";
import { CHARACTER_BODIES, type CharacterShape } from "../src/components/common/character/catalog";
import { CHARACTER_AVATAR_VIEWBOX, createCharacterAnimator } from "../src/components/common/character/characterAnimator";

test("终态头像持续保留成功或失败表情，显式表情仍可覆盖", () => {
  for (const [state, expression] of [["finished", "happy"], ["failed", "sad"]] as const) {
    const terminal = createCharacterAnimator({ state, fit: "avatar" });
    const expected = createCharacterAnimator({ state, expression, fit: "avatar" });
    const overridden = createCharacterAnimator({ state, expression: "neutral", fit: "avatar" });
    for (let step = 0; step < 5; step++) {
      terminal.advance(1.5);
      expected.advance(1.5);
      overridden.advance(1.5);
      assert.equal(terminal.svg("terminal"), expected.svg("terminal"));
      assert.notEqual(terminal.svg("terminal"), overridden.svg("terminal"));
    }
  }
});

function viewport(svg: string): string {
  return svg.match(/viewBox="([^"]+)"/)?.[1] || "";
}

test("头像framing覆盖25种形状且为有限正方形画布", () => {
  assert.deepEqual(Object.keys(CHARACTER_AVATAR_VIEWBOX), Object.keys(CHARACTER_BODIES));
  for (const frame of Object.values(CHARACTER_AVATAR_VIEWBOX)) {
    const values = frame.split(" ").map(Number);
    assert.equal(values.length, 4);
    assert.ok(values.every(Number.isFinite));
    assert.ok(values[2] > 0);
    assert.equal(values[2], values[3]);
  }
});

test("默认源viewport和SVG几何保持不变，头像framing仅修改viewport", () => {
  for (const shape of Object.keys(CHARACTER_BODIES) as CharacterShape[]) {
    const source = createCharacterAnimator({ shape, state: "working" });
    const explicitDefault = createCharacterAnimator({ shape, state: "working", fit: "default" });
    const avatar = createCharacterAnimator({ shape, state: "working", fit: "avatar" });
    for (const elapsed of [0, 0.5, 1, 1.5]) {
      source.advance(elapsed);
      explicitDefault.advance(elapsed);
      avatar.advance(elapsed);
      const original = source.svg("same-instance");
      assert.equal(viewport(original), "0 0 256 256");
      assert.equal(explicitDefault.svg("same-instance"), original);
      assert.equal(viewport(avatar.svg("same-instance")), CHARACTER_AVATAR_VIEWBOX[shape]);
      assert.equal(avatar.svg("same-instance").replace(/viewBox="[^"]+"/, 'viewBox="0 0 256 256"'), original);
    }
  }
});

test("头像各常用状态保持同一安全frame，未采样的状态和动作保留源viewport", () => {
  for (const state of ["idle", "working", "waiting", "finished", "failed", "sleeping"] as const) {
    const avatar = createCharacterAnimator({ shape: "blob", state, fit: "avatar" });
    avatar.advance(1.5);
    assert.equal(viewport(avatar.svg("state")), CHARACTER_AVATAR_VIEWBOX.blob);
  }
  for (const options of [{ state: "orbit" }, { state: "working", action: "Rotation_A" }] as const) {
    const avatar = createCharacterAnimator({ ...options, fit: "avatar" });
    assert.equal(viewport(avatar.svg("fallback")), "0 0 256 256");
  }
});
