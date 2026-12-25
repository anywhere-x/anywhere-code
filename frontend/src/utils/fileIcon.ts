/**
 * File tree / chip icons: assets live in assets/icons/file-types (self-maintained, never
 * overwritten from npm).
 *
 *   - a dedicated SVG exists (python / yaml / json …) → use it
 *   - everything else falls back to text (a few horizontal lines)
 */
import iconMap from "../assets/icons/file-types/icon-map.json";
import { fileExt } from "./fileType";

type IconMap = {
  fileExtensions: Record<string, string>;
  fileNames: Record<string, string>;
  folderNames: Record<string, string>;
  file: string;
  folder: string;
};

const MAP = iconMap as IconMap;

export const TEXT_FALLBACK_ICON = "text";
export const UNKNOWN_FILE_ICON = "file";

function filenameFromPath(path: string): string {
  const segments = path.split("/");
  return segments[segments.length - 1] ?? path;
}

function lookupFileIcon(fileName: string): string {
  const lower = fileName.toLowerCase();
  const named = MAP.fileNames[fileName] ?? MAP.fileNames[lower];
  if (named) return named;
  const ext = fileExt(fileName);
  if (ext && MAP.fileExtensions[ext]) return MAP.fileExtensions[ext];
  const suffix = lower.includes(".") ? lower.slice(lower.indexOf(".") + 1) : "";
  if (suffix && MAP.fileExtensions[suffix]) return MAP.fileExtensions[suffix];
  return MAP.file;
}

function lookupFolderIcon(dirName: string): string {
  return MAP.folderNames[dirName] ?? MAP.folderNames[dirName.toLowerCase()] ?? MAP.folder;
}

export function resolveFileIconName(fileName: string, isDir = false): string {
  if (isDir) return lookupFolderIcon(filenameFromPath(fileName));

  const fromMap = lookupFileIcon(filenameFromPath(fileName));
  if (fromMap !== UNKNOWN_FILE_ICON) return fromMap;
  return TEXT_FALLBACK_ICON;
}

export function resolveFileIconUrl(fileName: string, isDir = false): string {
  return `/assets/icons/file-types/${resolveFileIconName(fileName, isDir)}.svg`;
}
