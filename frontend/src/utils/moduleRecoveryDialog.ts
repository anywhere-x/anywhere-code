import { h, render, type AppContext } from "vue";
import { ElButton, ElDialog } from "element-plus/es/components/index.mjs";
import { t } from "../composables/useLocale";

export type ModuleRecoveryAction = "confirm" | "cancel" | "close" | "invalidated";
export interface ModuleRecoveryPrompt {
  result: Promise<ModuleRecoveryAction>;
  /** Close only this prompt; never dismiss unrelated application confirmations. */
  close: () => void;
}
let appContext: AppContext | null = null;
export function setModuleRecoveryAppContext(context: AppContext): void { appContext = context; }

/** A small dedicated dialog gives its owner a public, deterministic disposer.
 * No global MessageBox.close(), private service instance or DOM-lifetime inference.
 */
export function openModuleRecoveryDialog(): ModuleRecoveryPrompt {
  const host = document.createElement("div");
  document.body.appendChild(host);
  let settled = false;
  let resolve!: (action: ModuleRecoveryAction) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<ModuleRecoveryAction>((done, fail) => { resolve = done; reject = fail; });
  const finish = (action: ModuleRecoveryAction) => {
    if (settled) return;
    settled = true;
    try {
      render(null, host);
      resolve(action);
    } catch (error) {
      reject(error);
    } finally {
      host.remove();
    }
  };
  const vnode = h(ElDialog, {
    modelValue: true,
    title: t("common.reloadAppTitle"),
    width: "min(480px, calc(100vw - 32px))",
    appendToBody: true,
    closeOnClickModal: false,
    onClose: () => finish("close"),
    "onUpdate:modelValue": (visible: boolean) => { if (!visible) finish("close"); },
  }, {
    default: () => h("p", t("common.reloadAppConfirm")),
    footer: () => [
      h(ElButton, { onClick: () => finish("cancel") }, () => t("common.cancel")),
      h(ElButton, { type: "primary", onClick: () => finish("confirm") }, () => t("common.reloadApp")),
    ],
  });
  if (appContext) vnode.appContext = appContext;
  try {
    render(vnode, host);
  } catch (error) {
    render(null, host);
    host.remove();
    throw error;
  }
  return { result, close: () => finish("invalidated") };
}
