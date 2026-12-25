import type { CharacterBody, CharacterState, CharacterExpression, CharacterGesture } from "../catalog";
import type clips from "./clips.json";

export interface Motion {
  readonly face: string;
  readonly time: number;
  readonly duration: number;
  readonly loopCount: number;
  load(clip: typeof clips[number], options?: { phase?: number; transition?: "bridge" | "cut" }): void;
  holdFace(expression: CharacterExpression | null): void;
  setExpression(expression: CharacterExpression): void;
  advance(seconds: number): void;
  frame(): unknown;
  blink(): void;
  poke(gesture: CharacterGesture): void;
}
export function createMotion(options: { body: CharacterBody }): Motion;
export function createStateController(motion: Motion, state: CharacterState, options: {
  seed: number;
  firstPhase: number;
  isCompact: boolean;
}): { advance(seconds: number): void };
export function renderFrame(frame: unknown, appearance: {
  ink: number[];
  spot: number[];
  cutout: boolean;
  inkPaint: string;
}, size: number, id: string, options: { displaySize: number; viewBox?: string }): string;
