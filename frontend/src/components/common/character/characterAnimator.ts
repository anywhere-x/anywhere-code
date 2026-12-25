import clips from "./grok/clips.json";
import { createMotion, createStateController, renderFrame } from "./grok/runtime.js";
import { CHARACTER_BODIES, type CharacterAction, type CharacterExpression, type CharacterGesture, type CharacterShape, type CharacterState } from "./catalog";

export type CharacterFit = "default" | "avatar";

// Measured at 0.1s intervals across all Idle/Working/Done/Blocked clips (25 silhouettes).
// Square envelopes include at least 8 source units on every side, including spring motion.
// Keep one frame per shape across supported state changes; unfamiliar states/actions retain the source frame.
export const CHARACTER_AVATAR_VIEWBOX: Readonly<Record<CharacterShape, string>> = {
  blob: "10 7 226 226",
  pebble: "15 12 217 217",
  bean: "11 10 222 222",
  egg: "13 9 224 224",
  squircle: "12 4 230 230",
  tablet: "9 4 231 231",
  capsule: "15 9 224 224",
  cylinder: "12 5 230 230",
  hex: "8 2 237 237",
  gem: "11 10 223 223",
  crystal: "-13 -20 280 280",
  wedge: "4 9 250 250",
  shield: "5 2 234 234",
  dome: "18 26 220 220",
  arch: "12 9 233 233",
  cloud: "11 6 228 228",
  teardrop: "4 -1 243 243",
  leaf: "12 10 222 222",
  square: "14 5 225 225",
  sparkle: "-6 -13 263 263",
  clover: "17 9 220 220",
  flower: "6 0 240 240",
  heart: "14 7 222 222",
  house: "13 8 231 231",
  star: "-4 -11 261 261",
};
const AVATAR_STATES = new Set<CharacterState>(["idle", "working", "waiting", "finished", "failed", "sleeping"]);

export interface CharacterAnimationOptions {
  state: CharacterState;
  shape?: CharacterShape;
  expression?: CharacterExpression;
  action?: CharacterAction;
  fit?: CharacterFit;
}

/** Explicitly lock the assigned body so action clips cannot replace its silhouette. */
export function createCharacterAnimator(options: CharacterAnimationOptions) {
  const viewBox = options.fit === "avatar" && (options.action
    ? /^(Idle|Working|Done|Blocked)_/.test(options.action)
    : AVATAR_STATES.has(options.state))
    ? CHARACTER_AVATAR_VIEWBOX[options.shape ?? "blob"] : undefined;
  const motion = createMotion({ body: CHARACTER_BODIES[options.shape ?? "blob"] });
  const action = options.action && clips.find((clip) => clip.name === options.action);
  const controller = action ? null : createStateController(motion, options.state, {
    seed: 7, firstPhase: 0, isCompact: false,
  });
  if (action) motion.load(action, { transition: "cut" });

  function holdExpression(): void {
    // Terminal avatars keep their verdict even after the source clip transitions to idle.
    const expression = options.expression ?? (options.action ? undefined
      : options.state === "finished" ? "happy" : options.state === "failed" ? "sad" : undefined);
    if (expression) motion.holdFace(expression);
  }
  holdExpression();

  function advance(seconds: number): void {
    // Original spring integration expects small steps, including when sampling a still.
    let remaining = Math.min(Math.max(seconds, 0), 2);
    while (remaining > 0) {
      const step = Math.min(remaining, 1 / 60);
      motion.advance(step);
      controller?.advance(step);
      holdExpression();
      remaining -= step;
    }
  }

  return {
    advance,
    blink: () => motion.blink(),
    gesture: (gesture: CharacterGesture) => motion.poke(gesture),
    /** Only constant geometry and an instance ID enter SVG, never task text or tool input. */
    svg: (id: string) => renderFrame(motion.frame(), {
      ink: [0, 0, 0], spot: [0, 0, 0], cutout: true, inkPaint: "currentColor",
    }, 256, id, { displaySize: 256, ...(viewBox ? { viewBox } : {}) }),
  };
}
