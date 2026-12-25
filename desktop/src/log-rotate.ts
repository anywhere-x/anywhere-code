import fs from "node:fs";

/**
 * desktop.log size rotation (pure Node logic, no Electron dependency — unit tests import it directly).
 *
 * Policy: rotate once a single file exceeds 10MB, keeping 5 generations (desktop.log.1 ~ .5),
 * capping disk usage at 6 files x 10MB including the current one. The previous "rotate one
 * generation at startup only" approach let a single long session grow desktop.log without bound.
 */

export const LOG_MAX_BYTES = 10 * 1024 * 1024;
export const LOG_GENERATIONS = 5;

/**Whether the current file size reached the rotation threshold. */
export function shouldRotate(sizeBytes: number, maxBytes: number = LOG_MAX_BYTES): boolean {
  return sizeBytes >= maxBytes;
}

/**
 * Rename plan for rotation: .{g-1}->.g, …, .1->.2, current->.1 (in execution order).
 * Run it oldest to newest; a missing source is skipped (ENOENT). The oldest .g slot is cleared
 * first (see apply/pruneOldest) — when the whole chain exists, rename would overwrite anyway, but
 * with a gap in the history (say .4 missing) .g would be left behind as an orphan, and it must be
 * deleted explicitly to hold the disk cap.
 */
export function rotationPlan(file: string, generations: number): Array<[string, string]> {
  const renames: Array<[string, string]> = [];
  for (let i = generations - 1; i >= 1; i--) {
    renames.push([`${file}.${i}`, `${file}.${i + 1}`]);
  }
  renames.push([file, `${file}.1`]);
  return renames;
}

async function apply(
  file: string,
  generations: number,
  rename: (from: string, to: string) => Promise<void>,
  pruneOldest: (target: string) => Promise<void>,
): Promise<void> {
  await pruneOldest(`${file}.${generations}`);
  for (const [from, to] of rotationPlan(file, generations)) {
    try {
      await rename(from, to);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

/**Run rotation asynchronously (used on the runtime write path, so rename never blocks logging). */
export function applyRotation(file: string, generations: number): Promise<void> {
  return apply(
    file,
    generations,
    (from, to) => fs.promises.rename(from, to),
    (target) => fs.promises.rm(target, { force: true }),
  );
}

/**Run rotation synchronously (used on the startup path: a one-off cheap cost that guarantees later appends land in the new file). */
export function applyRotationSync(file: string, generations: number): void {
  try {
    fs.rmSync(`${file}.${generations}`, { force: true });
  } catch {
    /* A failed delete is either overwritten by the following rename or left as residue; never blocks */
  }
  for (const [from, to] of rotationPlan(file, generations)) {
    try {
      fs.renameSync(from, to);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}
