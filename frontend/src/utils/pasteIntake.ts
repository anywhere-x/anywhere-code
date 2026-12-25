/**
 * Where pasted files go in the input box (pure functions; the event handler only executes).
 *
 * Files on the clipboard have two destinations:
 * - bitmaps (inside the image allowlist) → the image attachment pipeline (sent out as inline
 *   images alongside the message);
 * - every other file (vector images such as SVG, documents, archives …) → a file link reference in
 *   the editor, the same shape as dropping in from the file tree or the desktop.
 *
 * The decision only honors the image allowlist, never the `image/*` prefix: a prefix check would
 * wrongly route vector formats the model side does not accept (SVG) into the image pipeline, where
 * they would be rejected at the allowlist — losing even the chance to paste them as ordinary files.
 */
import { isSupportedUserImage } from "../types/userImages";

/** The minimal file info the decision needs (File satisfies it naturally; a plain object is enough in tests). */
export interface PasteFileCandidate {
  name: string;
  type: string;
}

/** The absolute local file path resolved by the desktop shell (absent in a pure browser). */
export interface LocalPasteFile {
  path: string;
  isDir: boolean;
}

export interface PasteIntake<T extends PasteFileCandidate> {
  /** Bitmaps that enter the image attachment pipeline. */
  images: T[];
  /** Local files that can be inserted as file links. */
  localFiles: LocalPasteFile[];
  /** Files that are neither allowlisted bitmaps nor able to provide a disk path: this environment cannot place them. */
  unplaceable: T[];
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/**
 * Distribute clipboard files to their respective destinations.
 *
 * `localPaths` and `files` share origin and order (both come from this event's clipboardData.files)
 * and are aligned by index when the counts match; otherwise they are matched by file name (the
 * shell may drop individual unreadable files).
 */
export function planPasteIntake<T extends PasteFileCandidate>(
  files: readonly T[],
  localPaths: readonly LocalPasteFile[] = [],
): PasteIntake<T> {
  const images: T[] = [];
  const localFiles: LocalPasteFile[] = [];
  const unplaceable: T[] = [];
  const byIndex = localPaths.length === files.length;
  const claimed = new Set<number>();

  const takeByName = (name: string): LocalPasteFile | undefined => {
    for (let i = 0; i < localPaths.length; i += 1) {
      if (claimed.has(i)) continue;
      if (baseName(localPaths[i]!.path) !== name) continue;
      claimed.add(i);
      return localPaths[i];
    }
    return undefined;
  };

  files.forEach((file, index) => {
    if (isSupportedUserImage(file)) {
      images.push(file);
      return;
    }
    if (byIndex) {
      claimed.add(index);
      localFiles.push(localPaths[index]!);
      return;
    }
    const hit = takeByName(file.name);
    if (hit) localFiles.push(hit);
    else unplaceable.push(file);
  });

  return { images, localFiles, unplaceable };
}
