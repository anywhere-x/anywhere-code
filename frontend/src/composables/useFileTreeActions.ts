/** File-tree right-click actions: an action captures its device, path and account, and is cancelled when the binding changes or the component unmounts. */
import { reactive, watch, type Ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import * as api from "../api";
import { authedFetch } from "../api";
import { onUserScopeReset, userScopeVersion } from "../utils/userScope";
import { t } from "./useLocale";
import type { TreeNode } from "./useFileTree";

export interface FileTreeActionsDeps {
  readonly: () => boolean;
  deviceId: () => string;
  panelWorkspace: Ref<string>;
  selectedNode: Ref<TreeNode | null>;
  refreshSubtree: (dirPath: string) => Promise<void>;
}

export function useFileTreeActions(deps: FileTreeActionsDeps) {
  const { readonly, deviceId, panelWorkspace, selectedNode, refreshSubtree } = deps;
  const ctxMenu = reactive({ show: false, x: 0, y: 0, node: null as TreeNode | null });
  let lifecycle = 0, disposed = false;
  const dialogs = new Map<symbol, () => void>();
  function ctxDir(): string {
    if (ctxMenu.node?.type === "directory") return ctxMenu.node.path;
    return ctxMenu.node?.path.replace(/\/[^/]+$/, "") || panelWorkspace.value;
  }
  function capture() {
    const node = ctxMenu.node;
    return { deviceId: deviceId(), root: panelWorkspace.value, dir: ctxDir(), scope: userScopeVersion(), lifecycle,
      node: node ? { path: node.path, name: node.name, type: node.type } : null };
  }
  type Target = ReturnType<typeof capture>;
  function current(target: Target) {
    return !disposed && !readonly() && target.lifecycle === lifecycle && target.scope === userScopeVersion()
      && target.deviceId === deviceId() && target.root === panelWorkspace.value;
  }
  function closeCtxMenu() { ctxMenu.show = false; }
  function retire() {
    lifecycle++; closeCtxMenu(); ctxMenu.node = null;
    if (dialogs.size) { for (const cancel of dialogs.values()) cancel(); ElMessageBox.close(); dialogs.clear(); }
  }
  const stopReset = onUserScopeReset(retire);
  const stopBinding = watch(() => [deviceId(), panelWorkspace.value, readonly()], retire, { flush: "sync" });
  function dispose() {
    if (disposed) return;
    disposed = true; retire(); stopReset(); stopBinding();
  }
  async function dialog<T>(run: () => Promise<T>): Promise<T> {
    const id = Symbol();
    const cancellation = new Promise<never>((_resolve, reject) => dialogs.set(id, () => reject("cancel")));
    try { return await Promise.race([run(), cancellation]); } finally { dialogs.delete(id); }
  }
  function failed(target: Target, action: string, error: unknown) {
    if (current(target) && error !== "cancel" && error !== "close") {
      ElMessage.error(t("composables.fileTreeActions.failed", {
        action,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }
  async function refreshed(target: Target, dir: string, message: string) {
    if (!current(target)) return;
    await refreshSubtree(dir);
    if (current(target)) ElMessage.success(message);
  }
  function onTreeContextmenu(e: MouseEvent, node: TreeNode | null) {
    if (disposed || readonly()) return;
    ctxMenu.node = node;
    if (node) selectedNode.value = node;
    ctxMenu.show = true; ctxMenu.x = e.clientX; ctxMenu.y = e.clientY;
  }
  async function ctxNewFile() {
    const target = capture(); closeCtxMenu(); if (!current(target)) return;
    try {
      const r = await dialog(() => ElMessageBox.prompt(
        t("composables.fileTreeActions.fileName"),
        t("composables.fileTreeActions.newFileTitle"),
        { confirmButtonText: t("composables.fileTreeActions.create"), cancelButtonText: t("common.cancel") },
      ));
      if (!current(target) || !r.value?.trim()) return;
      await api.files.save({ deviceId: target.deviceId, path: `${target.dir}/${r.value.trim()}` }, "", false);
      await refreshed(target, target.dir, t("composables.fileTreeActions.created"));
    } catch (error) { failed(target, t("composables.fileTreeActions.createFile"), error); }
  }
  async function ctxNewDir() {
    const target = capture(); closeCtxMenu(); if (!current(target)) return;
    try {
      const r = await dialog(() => ElMessageBox.prompt(
        t("composables.fileTreeActions.dirName"),
        t("composables.fileTreeActions.newDirTitle"),
        { confirmButtonText: t("composables.fileTreeActions.create"), cancelButtonText: t("common.cancel") },
      ));
      if (!current(target) || !r.value?.trim()) return;
      await api.files.mkdir(target.deviceId, `${target.dir}/${r.value.trim()}`);
      await refreshed(target, target.dir, t("composables.fileTreeActions.created"));
    } catch (error) { failed(target, t("composables.fileTreeActions.createDir"), error); }
  }
  async function ctxUpload() {
    const target = capture(); closeCtxMenu(); if (!current(target)) return;
    const input = document.createElement("input"); input.type = "file";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file || !current(target)) return;
      const location = { deviceId: target.deviceId, path: `${target.dir}/${file.name}` };
      try {
        await api.files.upload(location, file, true);
        await refreshed(target, target.dir, t("composables.fileTreeActions.uploaded"));
      } catch (error) { failed(target, t("composables.fileTreeActions.upload"), error); }
    };
    input.click();
  }
  async function ctxRename() {
    const target = capture(); closeCtxMenu(); const node = target.node; if (!node || !current(target)) return;
    try {
      const r = await dialog(() => ElMessageBox.prompt(
        t("composables.fileTreeActions.newName"),
        t("composables.fileTreeActions.renameTitle"),
        { inputValue: node.name, confirmButtonText: t("composables.fileTreeActions.rename"), cancelButtonText: t("common.cancel") },
      ));
      if (!current(target) || !r.value?.trim()) return;
      const parent = node.path.replace(/\/[^/]+$/, "");
      await api.files.move({ deviceId: target.deviceId, path: node.path }, `${parent}/${r.value.trim()}`);
      await refreshed(target, parent, t("composables.fileTreeActions.renamed"));
    } catch (error) { failed(target, t("composables.fileTreeActions.rename"), error); }
  }
  async function ctxDelete() {
    const target = capture(); closeCtxMenu(); const node = target.node; if (!node || !current(target)) return;
    try {
      await dialog(() => ElMessageBox.confirm(
        t("composables.fileTreeActions.deleteConfirm", { name: node.name })
          + (node.type === "directory" ? t("composables.fileTreeActions.deleteDirNote") : ""),
        t("composables.fileTreeActions.deleteTitle"),
        { type: "warning", confirmButtonText: t("composables.fileTreeActions.delete"), cancelButtonText: t("common.cancel") },
      ));
      if (!current(target)) return;
      await api.files.remove({ deviceId: target.deviceId, path: node.path });
      if (!current(target)) return;
      if (selectedNode.value?.path === node.path) selectedNode.value = null;
      await refreshed(target, node.path.replace(/\/[^/]+$/, ""), t("composables.fileTreeActions.deleted"));
    } catch (error) { failed(target, t("composables.fileTreeActions.delete"), error); }
  }
  async function ctxDownload() {
    const target = capture(); closeCtxMenu(); const node = target.node; if (!node || node.type !== "file" || !current(target)) return;
    try {
      const resp = await authedFetch(api.files.get({ deviceId: target.deviceId, path: node.path }));
      if (!current(target)) return;
      if (!resp.ok) throw new Error(t("composables.fileTreeActions.downloadFailed", { status: resp.status }));
      const blob = await resp.blob(); if (!current(target)) return;
      const blobUrl = URL.createObjectURL(blob), a = document.createElement("a");
      try { a.href = blobUrl; a.download = node.name; document.body.appendChild(a); a.click(); a.remove(); }
      finally { URL.revokeObjectURL(blobUrl); }
    } catch (error) { failed(target, t("composables.fileTreeActions.download"), error); }
  }
  return { ctxMenu, ctxDir, onTreeContextmenu, closeCtxMenu, ctxNewFile, ctxNewDir, ctxUpload, ctxRename, ctxDelete, ctxDownload, dispose };
}
