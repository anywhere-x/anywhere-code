/**
 * File type classification — lets WorkspacePanel choose preview or edit mode.
 *
 * Classification dimensions (mutually exclusive, by priority):
 *   - markdown: .md/.markdown, rich-text preview plus switchable CodeMirror editing
 *   - html: .html/.htm, iframe preview plus switchable CodeMirror editing
 *   - svg: .svg, inline-rendered preview plus switchable CodeMirror (xml) editing
 *   - image: images, native browser preview
 *   - binary: binary (archives/fonts/audio-video/pdf and so on), no preview or editing
 *   - large: text over 2MB, reported as unsupported to avoid stutter
 *   - editable: all other text/code, CodeMirror editing
 *
 * No extension, or an unregistered binary extension: rely on byte/text probing (NUL, control
 * characters, replacement characters).
 */

export type FileCategory = "markdown" | "html" | "svg" | "image" | "binary" | "large" | "editable";

const IMAGE_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "tiff", "heic", "heif",
]);

const BINARY_EXTS = new Set([
  // archives / installers
  "zip", "gz", "tar", "7z", "rar", "bz2", "xz", "tgz", "zst", "lz4", "lzma", "cab",
  "whl", "egg", "apk", "aab", "ipa", "deb", "rpm", "msi", "crx", "vsix",
  // fonts
  "woff", "woff2", "ttf", "eot", "otf", "ttc",
  // audio and video
  "mp3", "mp4", "mov", "avi", "mkv", "flac", "wav", "ogg", "webm", "m4a", "aac", "m4v",
  // documents / design files
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "psd", "ai", "sketch", "fig",
  // executables / libraries / build output
  "exe", "dll", "so", "dylib", "bin", "class", "jar", "pyc", "pyo", "pyd", "wasm",
  "o", "a", "lib", "obj", "node",
  // databases / disk images
  "db", "sqlite", "sqlite3", "iso", "img", "dmg", "vmdk",
  // models / data
  "pt", "pth", "onnx", "pb", "tflite", "gguf", "ggml", "safetensors", "ckpt",
  "h5", "hdf5", "npy", "npz", "pkl", "pickle", "parquet", "avro", "orc", "arrow", "feather",
  // certificates / others
  "der", "p12", "pfx", "glb", "fbx", "blend", "icns",
]);

const BINARY_NAMES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
]);

/** Text files beyond this size are not edited inline (to avoid CodeMirror stutter). */
export const LARGE_FILE_THRESHOLD = 2 * 1024 * 1024;

/** Images beyond this size are not previewed (to avoid crashing the renderer while loading a huge image). */
export const LARGE_IMAGE_THRESHOLD = 50 * 1024 * 1024;

/** Categories that must be read as full text (the rest go through blob / are not read at all, so large or binary files cannot blow things up). */
export function isTextCategory(c: FileCategory): boolean {
  return c === "editable" || c === "markdown" || c === "html" || c === "svg";
}

/** Get the file extension (lowercase, without the dot). */
export function fileExt(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx < 0) return "";
  return name.slice(idx + 1).toLowerCase();
}

function fileBaseName(name: string): string {
  return (name.split("/").pop()?.split("\\").pop() || name).toLowerCase();
}

/** Decide the file type category. size is optional (when unknown, decide by extension and never classify as large). */
export function fileCategory(name: string, size?: number | null): FileCategory {
  if (BINARY_NAMES.has(fileBaseName(name))) return "binary";
  const ext = fileExt(name);
  // Binary never supports preview (regardless of size) and takes priority over the size decision.
  if (BINARY_EXTS.has(ext)) return "binary";
  // Images have their own threshold: over the limit becomes large, otherwise image.
  if (IMAGE_EXTS.has(ext)) {
    if (size != null && size > LARGE_IMAGE_THRESHOLD) return "large";
    return "image";
  }
  // Other text (md/html/svg/editable) uniformly uses the text threshold for large, so a full read of huge text cannot blow up.
  if (size != null && size > LARGE_FILE_THRESHOLD) return "large";
  if (["md", "markdown"].includes(ext)) return "markdown";
  if (["html", "htm"].includes(ext)) return "html";
  if (ext === "svg") return "svg";
  return "editable";
}

/**
 * Raw byte probing: NUL or too many C0 control characters → binary.
 * High-bit bytes are not treated as binary (UTF-8 CJK would be hit by mistake).
 */
export function bytesLookBinary(bytes: Uint8Array): boolean {
  if (!bytes.length) return false;
  const n = Math.min(bytes.length, 800);
  let control = 0;
  for (let i = 0; i < n; i++) {
    const b = bytes[i]!;
    if (b === 0) return true;
    if (b < 9 || (b > 13 && b < 32) || b === 127) control += 1;
  }
  return control / n > 0.1;
}

/**
 * Probing after text decoding: NUL, U+FFFD replacement characters, too many C0 control characters
 * → binary. A CodeMirror document cannot contain NUL, and a binary opened as text would be
 * rewritten right away, wrongly marking it dirty.
 */
export function textLooksBinary(text: string): boolean {
  if (!text) return false;
  if (text.includes("\0")) return true;
  const n = Math.min(text.length, 4000);
  let bad = 0;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (c === 0xfffd) {
      bad += 1;
      continue;
    }
    if (c < 9 || (c > 13 && c < 32) || c === 127) bad += 1;
  }
  return bad / n > 0.08;
}
