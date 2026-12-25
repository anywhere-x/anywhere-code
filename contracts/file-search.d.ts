/** Explicit workspace only: omitted scopes never fall back to the device data root. */
export interface FileSearchRequest {
  deviceId: string;
  workspace: string;
  query: string;
}
export interface FileSearchItem {
  name: string;
  path: string;
  /** Workspace-relative display path, using / on every platform. */
  relativePath: string;
  type: 'file' | 'directory';
}
export interface FileSearchError {
  path: string;
  code: string;
  message: string;
  retryable: boolean;
}
export interface FileSearchResult {
  items: FileSearchItem[];
  /** A traversal/result/time budget or descendant error prevented an exhaustive search. */
  incomplete: boolean;
  errors: FileSearchError[];
}
