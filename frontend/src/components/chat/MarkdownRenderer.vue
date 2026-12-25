<template>
  <div v-bind="$attrs" class="markdown-body"
    @mouseover="showReferencePopover"
    @mouseout="scheduleHideElementPopover"
    @focusin="showReferencePopover"
    @focusout="scheduleHideElementPopover"
    @click="openReference"
    @keydown="activateReference"
  >
  <div ref="containerRef" class="markdown-renderer-content"></div>
  <ResourcePreviewDialog
    v-if="skillPreview.visible.value"
    :visible="skillPreview.visible.value"
    :loading="skillPreview.loading.value"
    :error="skillPreview.error.value"
    :target="skillPreview.target.value"
    @close="skillPreview.close"
    @retry="skillPreview.retry"
  />
  </div>
</template>

<script lang="ts">
import type { SessionBus } from "../../composables/useSessionBus";

// Message bodies in the same workbench share a bus. A newer link click replaces a pending HTML click even across bodies.
const pendingHtmlClicks = new WeakMap<SessionBus, symbol>();
</script>

<script setup lang="ts">
import { computed, inject, ref, unref, watch, onMounted, onBeforeUnmount, createApp, h, type App as VueApp, type Ref } from "vue";
import { ElImage } from "element-plus/es/components/index.mjs";
import {
  Renderer,
  createFilesComponent,
  createMathExtension,
  createTableEnhancer,
  type ComponentFactory,
  type MarkedExtensionConfig,
} from "@anywhere-x/markdown-renderer";
import katex from "katex";
import type { HtmlAnswers } from "../../view/htmlAnswer";
import { scrollableHtmlComponent } from "./htmlWheel";
import { answerCodeBlocks } from "./htmlActionBridge";
import { echartsComponent, mermaidComponent } from "./markdownCharts";
import "katex/dist/katex.min.css";
import type { FileLocation, DeviceStat } from "../../api";
import { useSessionBus, SESSION_BUS_KEY, SESSION_BUS_EVENTS } from "../../composables/useSessionBus";
import { cachedStat } from "../../composables/useMarkdownFileHandlers";
import { renderMarkdownLink, encodeFileLink, isHtmlDocPath, fileUrlOf } from "../../utils/markdownLinks";
import { createEmbeddedFileComponent, parseEmbeddedFileLocation } from "../../utils/markdownShow";
import { resolveFileIconUrl } from "../../utils/fileIcon";
import { hardenMarkdownRenderer, sanitizeMarkdownDom } from "../../utils/markdownSanitize";
import { planStreamUpdate, SMOOTH_RENDER_INTERVAL_MS } from "./streamUpdate";
import MdFileChip from "./MdFileChip.vue";
import { isEmbeddedBrowserAvailable } from "../../composables/useEmbeddedBrowser";
import { browserEnabled } from "../../caches/browserSettings";
import { t } from "../../composables/useLocale";
import { createUserMessageExtensions } from "./userMessageMarkdown";
import { hideElementPopover, showChipPopover, scheduleHideElementPopover } from "../../utils/elementPopover";
import { REFERENCE_CONTEXT_KEY } from "../../composables/referenceContext";
import { extractAtomicTokens } from "../../utils/editorParser";
import { showReferenceDetails } from "../../utils/referenceDetails";
import { devicesState } from "../../caches/devices";
import type { StoredUserImage } from "../../types/userImages";
import { useSkillReferencePreview } from "../../composables/useSkillReferencePreview";
import ResourcePreviewDialog from "../common/ResourcePreviewDialog.vue";
import "../../styles/syntaxTags.css";

/** File operation interface — injected by the parent; the component never calls the api directly. */
export interface FileHandlers {
  batchStat: (locations: FileLocation[]) => Promise<{ results: Array<{ location: FileLocation; stat?: DeviceStat }> }>;
  read: (location: FileLocation) => Promise<string>;
  getUrl: (location: FileLocation) => string;
}

/** Inline render size cap for files inside a show/files block: beyond it an MdFileChip is mounted instead (click to open), so a huge file cannot blow the render. */
const MAX_REF_FILE_SIZE = 2 * 1024 * 1024;

defineOptions({ inheritAttrs: false });

const props = defineProps<{
  content: string;
  htmlAnswers?: HtmlAnswers;
  answerId?: string;
  annotationImages?: StoredUserImage[];
  /** Optional per-instance extensions in addition to the shared reference syntax. */
  extensions?: MarkedExtensionConfig[];
  /**Streaming mode: enables incremental append + interpolated rendering (typewriter effect). */
  smooth?: boolean;
  /**Plain-text mode: disables rich components such as ECharts/Mermaid and does not lazy-load those dependencies.
   * Used for thinking content — reasoning needs no charts, and this avoids loading the ~2.5MB of heavy libraries. */
  plain?: boolean;
  /** Device explicitly declared by the engine's current workspace; a ref so the mounted body follows the effective workspace. */
  deviceId?: string | Readonly<Ref<string | undefined>>;
  /** Resolution base for relative links: the directory of the file currently being previewed (passed by the file panel
   * preview; not passed in the conversation area — relative links keep the safeLink fallback). */
  baseDir?: string;
  /** File operation handlers (batchStat/read/getUrl). The parent passes them in from api; the component never imports api directly. */
  fileHandlers?: FileHandlers;
  /** Current session id — on desktop it navigates links into the built-in browser; omitted on web, where links open in a default new tab. */
  sessionId?: string;
}>();

const containerRef = ref<HTMLElement>();
let unmounted = false;
let renderer: Renderer | null = null;
// A live answer keeps this Vue instance when its committed identity arrives.
let htmlBlocks: ReturnType<typeof answerCodeBlocks> | undefined;
let currentContent = "";
let waitContent = "";
let interval: ReturnType<typeof setInterval> | null = null;
// Micro Vue app instances mounted by fileComponent — each must be unmounted on destroy to prevent memory leaks.
const mountedFileApps: VueApp[] = [];
const contextDeviceId = computed(() => unref(props.deviceId));
/**
 * Sole-device fallback for undeclared file references: when the catalog has loaded and holds
 * exactly one device, a bare path (`file:///abs` / bare absolute path / panel-relative link) is
 * unambiguous, so the link stays clickable and opens on that device instead of degrading to the
 * disabled state. When the device is ambiguous, the link is rendered as a disabled span.
 */
const soleDeviceId = computed(() => {
  const devices = devicesState.deviceCatalog.value;
  return devices.length === 1 ? devices[0]!.device_id : undefined;
});
/** Effective fallback for undeclared targets: workspace device wins, sole device is the last resort. */
const fileLinkFallbackDeviceId = computed(() => contextDeviceId.value || soleDeviceId.value);
const contextChipRefreshers = new Set<() => void>();
// Current device id / session bus: used inside the fileComponent callback to restore the deviceId Mi() stripped and to
// provide the bus into the micro app (otherwise MdFileChip's inject cannot reach the bus).
const sessionBus = useSessionBus();

/**
 * Library-level dialogs (table fullscreen & co.) mount under document.body, outside every
 * renderer container, so their cloned content never sees the container's delegated handlers.
 * Each renderer "claims" a dialog right after it opens by registering its file-link routing
 * closure here; a module-level document listener then serves clicks inside the dialog.
 * WeakMap: the entry dies with the dialog node (the library removes it on close, no event).
 */
type DialogFileLinkOpener = (anchor: Element) => void;
const claimedDialogs = new WeakMap<Element, DialogFileLinkOpener>();
let dialogFileLinkListenerInstalled = false;

/** One document-level capture listener serves every claimed dialog (installed with the first renderer). */
function installDialogFileLinkListener(): void {
  if (dialogFileLinkListenerInstalled || typeof document === "undefined") return;
  dialogFileLinkListenerInstalled = true;
  document.addEventListener("keydown", (event) => {
    const anchor = keyboardFileLink(event);
    if (!anchor) return;
    const dialog = anchor.closest(".md-dialog-wrap");
    if (dialog && claimedDialogs.has(dialog)) {
      event.preventDefault();
      anchor.click();
    }
  });
  document.addEventListener("click", (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    const anchor = e.target instanceof Element ? e.target.closest("a.md-inline-file-link") : null;
    if (!anchor) return;
    const dialog = anchor.closest(".md-dialog-wrap");
    if (!dialog) return;
    const opener = claimedDialogs.get(dialog);
    if (!opener) return;
    e.preventDefault();
    e.stopPropagation();
    if (anchor.classList.contains("is-missing")) return;
    opener(anchor);
  }, { capture: true });
}
const referencePopoverOwner = {};
const referenceContext = inject(REFERENCE_CONTEXT_KEY, undefined);
const skillPreview = useSkillReferencePreview(() => referenceContext?.value);
watch(() => referenceContext?.value, () => hideElementPopover(referencePopoverOwner));

function referenceTarget(event: Event): HTMLElement | null {
  return event.target instanceof Element ? event.target.closest<HTMLElement>("[data-user-reference]") : null;
}
function showReferencePopover(event: MouseEvent | FocusEvent) {
  if (props.plain) return;
  const target = event.target instanceof Element
    ? event.target.closest<HTMLElement>("[data-user-reference], a.md-inline-file-link") : null;
  if (!target || (event.relatedTarget instanceof Node && target.contains(event.relatedTarget))) return;
  const source = target.dataset.referenceSource ?? (target.classList.contains("md-inline-file-link") && target.dataset.path
    ? encodeFileLink(target.dataset.deviceId ?? "local", target.dataset.path,
      target.querySelector(".md-inline-link-text")?.textContent ?? undefined, target.dataset.isDir === "1") : undefined);
  if (source) target.removeAttribute("title");
  const token = source ? extractAtomicTokens(source)[0] : undefined;
  if (token) showReferenceDetails(target, token, () => referenceContext?.value, referencePopoverOwner, props.annotationImages);
  else showChipPopover(target, target.dataset.chipTitle ?? "", target.dataset.chipDetail, referencePopoverOwner);
}
function openReference(event: Event) {
  const target = referenceTarget(event);
  if (props.plain || !target) return;
  const source = target.dataset.referenceSource;
  const token = source ? extractAtomicTokens(source)[0] : undefined;
  if (token?.block.type === "skill") {
    event.preventDefault();
    event.stopPropagation();
    hideElementPopover(referencePopoverOwner);
    void skillPreview.open(token.block.name);
    return;
  }
  if (!sessionBus || !target.dataset.path) return;
  event.preventDefault();
  sessionBus.emit(SESSION_BUS_EVENTS.openFile, { deviceId: target.dataset.deviceId || "local", path: target.dataset.path, isDir: false });
  sessionBus.emit(SESSION_BUS_EVENTS.focusDockFiles, undefined);
}
function keyboardFileLink(event: KeyboardEvent): HTMLAnchorElement | null {
  if (event.key !== "Enter" || event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  return event.target instanceof Element
    ? event.target.closest<HTMLAnchorElement>("a.md-inline-file-link:not([aria-disabled='true'])")
    : null;
}
function activateReference(event: KeyboardEvent) {
  const fileLink = props.plain ? null : keyboardFileLink(event);
  if (fileLink) {
    event.preventDefault();
    fileLink.click();
    return;
  }
  if (event.key === "Enter" || event.key === " ") openReference(event);
}
watch(() => props.content, () => hideElementPopover(referencePopoverOwner));
watch(() => props.annotationImages, () => {
  hideElementPopover(referencePopoverOwner);
  if (renderer && !props.smooth) { htmlBlocks?.reset(); renderer.clear(); renderer.appendContent(currentContent); }
}, { deep: true });


/** File links share the normal device/path parser; historical locators remain readable. */
function parseLocator(symbol: string): FileLocation {
  const location = parseEmbeddedFileLocation(symbol);
  if (!location) throw new Error("Invalid file reference: [name](file://device/absolute/path)");
  return location;
}


/** File callback of the show/files component: parse the locator -> call the device file API.
 * The renderer decides how to render by file extension (md->markdown, image->img, text->fenced code block,
 * echarts/mermaid/mmd->wrapped in ```echarts/```mermaid and handed to the chart component). */
const fileCallbacks = {
  async getFileDescription(symbol: string) {
    const loc = parseLocator(symbol);
    try {
      const stat = await cachedStat(loc);
      return { fileName: loc.path.split("/").pop() || loc.path, fileSize: stat.size };
    } catch {
      // A stat failure does not block rendering: fall back to the filename + 0, consistent with the previous explorer.
      return { fileName: loc.path.split("/").pop() || loc.path, fileSize: 0 };
    }
  },
  async getFileContent(symbol: string) {
    if (!props.fileHandlers) throw new Error(t("chat.markdown.noFileHandlers"));
    return props.fileHandlers.read(parseLocator(symbol));
  },
  getResourceUrl(symbol: string) {
    try {
      if (!props.fileHandlers) return "";
      return props.fileHandlers.getUrl(parseLocator(symbol));
    } catch {
      return "";
    }
  },
};

/**
 * Files too large or unsupported for embedding fall back to a device-aware MdFileChip.
 * Explicit links preserve their device; historical bare paths need a known current device.
 * The returned handle owns the micro app, context refresher and pending stat callbacks.
 */
function mountFileChip(dom: HTMLElement, fileSymbol: string) {
  let declared: FileLocation | null = null;
  try { declared = parseLocator(fileSymbol); } catch { /* 裸路径需要明确的当前设备；未知时禁用。 */ }
  const path = declared?.path ?? fileSymbol.trim();
  const host = document.createElement("div");
  host.className = "md-file-host";
  dom.appendChild(host);
  let child: VueApp | null = null, revision = 0, disposed = false;
  const unmountChild = () => {
    if (!child) return;
    child.unmount();
    const idx = mountedFileApps.indexOf(child);
    if (idx >= 0) mountedFileApps.splice(idx, 1);
    child = null;
  };
  const mount = (deviceId: string | undefined, opts: { isDir?: boolean; exists?: boolean } = {}) => {
    if (disposed) return;
    unmountChild();
    child = createApp(MdFileChip, { path, deviceId, isDir: opts.isDir ?? false, exists: opts.exists ?? !!deviceId });
    if (sessionBus) child.provide<SessionBus>(SESSION_BUS_KEY, sessionBus);
    child.mount(host); mountedFileApps.push(child);
  };
  const refresh = () => {
    const attempt = ++revision;
    const deviceId = declared?.deviceId ?? fileLinkFallbackDeviceId.value;
    mount(deviceId);
    if (!deviceId || !path.startsWith("/")) return;
    cachedStat({ deviceId, path }).then((stat) => {
      if (!disposed && attempt === revision && host.isConnected && stat.type === "directory") mount(deviceId, { isDir: true });
    }).catch(() => {
      if (!disposed && attempt === revision && host.isConnected) mount(deviceId, { exists: false });
    });
  };
  refresh();
  const refreshContext = () => { if (!disposed && host.isConnected) refresh(); };
  if (!declared) contextChipRefreshers.add(refreshContext);
  return { destroy: () => {
    if (disposed) return;
    disposed = true;
    revision++;
    contextChipRefreshers.delete(refreshContext);
    unmountChild();
    host.remove();
  } };
}

/**
 * imageBlock 回调：用 Element Plus 的 el-image 渲染图片。
 *
 * 复用 el-image 自带的「点击放大预览 + 工具栏（缩放/旋转/下载）」和已配置的
 * el-image-viewer 主题，不再自己造一套预览弹窗。
 * 微应用实例由组件侧统一 unmount，避免泄漏。
 */
function mountImage(dom: HTMLElement, image: { src: string; alt: string }) {
  const host = document.createElement("div");
  host.className = "md-image-host";
  dom.appendChild(host);
  const app = createApp({
    render: () =>
      h(ElImage, {
        src: image.src,
        alt: image.alt || "",
        fit: "contain",
        lazy: true,
        previewSrcList: [image.src],
        previewTeleported: true,
        hideOnClickModal: true,
        style: "max-width: 100%; display: block;",
      }),
  });
  app.mount(host);
  return {
    destroy: () => {
      try { app.unmount(); } catch { /* 已卸载则忽略 */ }
    },
  };
}

function clearIntervalIfNeeded() {
  if (!interval) return;
  clearInterval(interval);
  interval = null;
}

/**
 * DOM sanitizing observer: whenever the rendering pipeline's exits add nodes (code block components, nested file reference
 * rendering, the library's built-in extensions, ...) it strips on* inline handlers, dangerous URLs and script/iframe-like
 * elements — defence in depth with hardenMarkdownRenderer (escaping/dropping components at the exit), covering other
 * pass-through paths inside the library that are unknown to us. Only newly added subtrees are processed, so the cost stays
 * acceptable under streaming interpolation.
 */
let sanitizeObserver: MutationObserver | null = null;

/** Desktop link click handler: intercepts <a> clicks and navigates through the built-in browser. */
let linkClickHandler: ((e: MouseEvent) => void) | null = null;
let linkSessionRevision = 0;

function installLinkClickHandler(container: HTMLElement | undefined): void {
  // Invalidate a pending click even if the same renderer switches away and back before stat completes.
  watch(() => props.sessionId, () => { linkSessionRevision++; }, { flush: "sync" });
  linkClickHandler = (e: MouseEvent) => {
    // Do not intercept when Ctrl/Meta/Shift is held (preserving the new-tab intent).
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (unmounted || !browserEnabled.value || !isEmbeddedBrowserAvailable() || !props.sessionId || !sessionBus) return;
    const target = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!target) return;
    const href = (target as HTMLAnchorElement).getAttribute("href");
    if (!href || !/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    e.stopPropagation();
    pendingHtmlClicks.delete(sessionBus);
    sessionBus.emit(SESSION_BUS_EVENTS.openBrowserLink, { sessionId: props.sessionId, url: href });
  };
  container?.addEventListener("click", linkClickHandler, { capture: true });
}

function installSanitizeObserver(container: HTMLElement): void {
  sanitizeObserver = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element) sanitizeMarkdownDom(node);
      }
    }
  });
  sanitizeObserver.observe(container, { childList: true, subtree: true });
}

/** File link fact correction: an asynchronous stat (through the cache) — a directory becomes a folder icon plus
 * data-is-dir; a missing file is greyed out and made non-interactive (is-missing). The same rule as MdFileChip's invalid
 * state. */
function resolveFileLinkFacts(anchor: Element): void {
  if ((anchor as HTMLElement).dataset.resolved === "1") return;
  (anchor as HTMLElement).dataset.resolved = "1";
  const path = anchor.getAttribute("data-path") || "";
  if (!path.startsWith("/")) return;
  const deviceId = anchor.getAttribute("data-device-id");
  if (!deviceId) return;
  cachedStat({ deviceId, path }).then((stat) => {
    if (stat.type !== "directory" || !anchor.isConnected) return;
    anchor.setAttribute("data-is-dir", "1");
    const icon = anchor.querySelector("img.md-inline-link-icon");
    if (icon) icon.setAttribute("src", resolveFileIconUrl(path, true));
  }).catch(() => {
    if (!anchor.isConnected) return;
    anchor.classList.add("is-missing");
    anchor.setAttribute("aria-disabled", "true");
    anchor.setAttribute("tabindex", "-1");
  });
}

/** File link observer: newly streamed a.md-inline-file-link anchors get their stat facts filled in one by one (idempotent). */
let fileLinkObserver: MutationObserver | null = null;

function installFileLinkObserver(container: HTMLElement): void {
  fileLinkObserver = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches("a.md-inline-file-link")) resolveFileLinkFacts(node);
        for (const anchor of node.querySelectorAll("a.md-inline-file-link")) {
          resolveFileLinkFacts(anchor);
        }
      }
    }
  });
  fileLinkObserver.observe(container, { childList: true, subtree: true });
}

/** File link clicks: delegated handling.
 *
 *   - HTML documents (local device + desktop built-in browser available) -> opened as a web page in the built-in browser,
 *     with fragments like `#/act2/2` after the path carried over as-is (the file panel's preview iframe does not run
 *     scripts, so SPA pages do not work there);
 *   - everything else -> the session bus opens the workspace file panel (the same event as MdFileChip). */
let fileLinkClickHandler: ((e: MouseEvent) => void) | null = null;

function installFileLinkClickHandler(container: HTMLElement | undefined): void {
  fileLinkClickHandler = (e: MouseEvent) => {
    // Modifier keys keep the browser's default behaviour (consistent with the new-tab intent for web links).
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    const target = e.target instanceof Element ? e.target.closest("a.md-inline-file-link") : null;
    if (!target || target.classList.contains("is-missing")) return;
    e.preventDefault();
    e.stopPropagation();
    void openFileLink(target);
  };
  container?.addEventListener("click", fileLinkClickHandler, { capture: true });
  installDialogClaimListener(container);
}

/** Shared open routing for an inline file-link anchor in the render container or a library dialog clone. */
async function openFileLink(target: Element): Promise<void> {
  if (unmounted || !sessionBus) return;
  const deviceId = target.getAttribute("data-device-id");
  if (!deviceId) return;
  const path = target.getAttribute("data-path") || "";
  let isDir = target.getAttribute("data-is-dir") === "1";
  const sessionId = props.sessionId;
  pendingHtmlClicks.delete(sessionBus);
  // Only local HTML candidates for the embedded browser need to wait for type.
  if (!isDir && deviceId === "local" && isHtmlDocPath(path) && sessionId && browserEnabled.value && isEmbeddedBrowserAvailable()) {
    const suffix = target.getAttribute("data-suffix") || "";
    const intent = Symbol();
    const revision = linkSessionRevision;
    pendingHtmlClicks.set(sessionBus, intent);
    let stat: DeviceStat;
    try {
      // Share the authorized Device stat with the link observer, which may still be awaiting it.
      stat = await cachedStat({ deviceId, path });
    } catch {
      return;
    }
    if (unmounted || !target.isConnected || revision !== linkSessionRevision || pendingHtmlClicks.get(sessionBus) !== intent) return;
    isDir = stat.type === "directory";
    if (stat.type === "file" && browserEnabled.value && isEmbeddedBrowserAvailable()) {
      sessionBus.emit(SESSION_BUS_EVENTS.openBrowserLink, { sessionId, url: fileUrlOf(path, suffix) });
      return;
    }
  }
  sessionBus.emit(SESSION_BUS_EVENTS.openFile, { deviceId, path, isDir });
  sessionBus.emit(SESSION_BUS_EVENTS.focusDockFiles, undefined);
}

/** The library appends the dialog during the toolbar click's target handler. Claim only the
 * dialog created by that click, after the handler has run and before the next interaction. */
function installDialogClaimListener(container: HTMLElement | undefined): void {
  const existingByClick = new WeakMap<MouseEvent, Set<Element>>();
  const tableDialogs = () => document.querySelectorAll(".md-dialog-wrap:has(> .md-table-dialog)");
  container?.addEventListener("click", (event) => {
    if (props.plain || !(event.target instanceof Element) || !event.target.closest(".md-table-toolbar")) return;
    existingByClick.set(event, new Set(tableDialogs()));
  }, { capture: true });
  container?.addEventListener("click", (event) => {
    const existing = existingByClick.get(event);
    if (!existing || unmounted) return;
    existingByClick.delete(event);
    const added = Array.from(tableDialogs()).filter(dialog => !existing.has(dialog));
    if (added.length !== 1) return;
    const dialog = added[0];
    sanitizeMarkdownDom(dialog);
    for (const anchor of dialog.querySelectorAll("a.md-inline-file-link")) {
      // The library serializes the source table. A pending lookup on the source only updates that node.
      anchor.removeAttribute("data-resolved");
      resolveFileLinkFacts(anchor);
    }
    claimedDialogs.set(dialog, openFileLink);
    installDialogFileLinkListener();
  });
}

/**Interpolated rendering: append 10% of the pending content every 16ms (typewriter effect).
 * Array.from splits safely (never cutting a surrogate pair the way substring would). */
function smoothRender() {
  if (!waitContent) { clearIntervalIfNeeded(); return; }
  const chars = Array.from(waitContent); // Split by Unicode code point so surrogate pairs are never cut.
  const renderLength = Math.ceil(chars.length * 0.1);
  if (renderLength > 0) {
    renderer?.appendContent(chars.slice(0, renderLength).join(""));
    waitContent = chars.slice(renderLength).join("");
  } else {
    clearIntervalIfNeeded();
  }
}

function render() {
  if (props.smooth) {
    if (interval === null) interval = setInterval(smoothRender, SMOOTH_RENDER_INTERVAL_MS);
    return;
  }
  clearIntervalIfNeeded();
  renderer?.appendContent(waitContent);
  waitContent = "";
}

onMounted(() => {
  // The skeleton can mount into a detached host. Chart dependencies are loaded by the
  // individual fence factories, so every Markdown body can render its text immediately.
  if (unmounted || !containerRef.value) return;
  // 富组件按语言注册；plain（思考内容）不注册任何组件 —— 等价于旧版 disableComponents。
  const refCallbacks = {
    ...fileCallbacks,
    maxRefFileSize: MAX_REF_FILE_SIZE,
    fileComponent: mountFileChip,
  };
  if (props.htmlAnswers) htmlBlocks = answerCodeBlocks(() => renderer, props.htmlAnswers, () => props.answerId, refCallbacks);
  const components: Record<string, ComponentFactory> = props.plain ? {} : {
    echarts: echartsComponent,
    mermaid: mermaidComponent,
    mmd: mermaidComponent,
    ref: createEmbeddedFileComponent(refCallbacks),
    show: createEmbeddedFileComponent(refCallbacks),
    preview: createEmbeddedFileComponent(refCallbacks),
    files: createFilesComponent(refCallbacks),
    // ```html 围栏：sandbox iframe（不含 allow-same-origin），与旧版内建组件一致
    html: scrollableHtmlComponent(),
    // ```math 围栏：旧版内建 MathComponent 的等价实现（行内/块级 $…$ 由 createMathExtension 负责）
    math: {
      mode: 'preview',
      mount(target, code) {
        try {
          target.innerHTML = katex.renderToString(code.text, { displayMode: true, throwOnError: false });
        } catch {
          target.textContent = code.text;
        }
      },
    },
  };

  renderer = new Renderer(containerRef.value, {
    components,
    codeBlock: htmlBlocks?.codeBlock,
    domMounters: [createTableEnhancer()],
    // 图片：交给 el-image（放大预览 + 工具栏），与产品其它图片展示保持一致
    imageBlock: mountImage,
    // 数学公式在 plain 模式同样可用（不属于组件能力）
    extensions: createMathExtension(katex),
    // Links always open in a new tab, so a click never navigates away in place.
    renderers: {
      // Custom link rendering: a file target (absolute path, may carry :line) -> inline file icon + blue bold, with a
      // delegated click open; http(s) -> HTTP icon; everything else goes through the safeLink allowlist fallback (escaped
      // against injection). In plain (thinking content) file links degrade to static display — the thinking block does not
      // fetch files and cannot open them.
      link: (token: { href: string; text: string }) =>
        renderMarkdownLink(token.href, token.text, {
          interactiveFileLinks: !props.plain,
          fallbackDeviceId: fileLinkFallbackDeviceId.value,
          basePath: props.baseDir,
        }),
    },
  });
  // Escape untrusted Markdown in all modes. Scriptable HTML runs only inside an opaque-origin sandbox.
  hardenMarkdownRenderer(renderer);
  // Register after hardening: this library version drops constructor extensions on parser rebuild.
  for (const extension of createUserMessageExtensions({ interactive: !props.plain, annotationImages: () => props.annotationImages ?? [] })) renderer.parser.addExtension(extension);
  for (const extension of props.extensions ?? []) renderer.parser.addExtension(extension);
  if (containerRef.value) installSanitizeObserver(containerRef.value);
  // Desktop: link clicks open the built-in browser; web uses the default target="_blank" new tab.
  installLinkClickHandler(containerRef.value);
  // File links: the fact-correction observer + click-to-open (works on desktop and web).
  if (containerRef.value) installFileLinkObserver(containerRef.value);
  installFileLinkClickHandler(containerRef.value);
  // The mount baseline lands in one go: it does not enter the waitContent queue and does not start the typewriter timer.
  // After a mid-stream refresh, the existing content materialized from the snapshot (status=STREAMING -> smooth=true) would,
  // if replayed through 10%/16ms interpolation, look like 2-4 seconds of "typing from the start" for long text — exactly the
  // "after a refresh it starts outputting again" experience users complained about. The baseline is appended directly and
  // only the later additions (the watch prefix-increment branch) go through the typewriter; the non-smooth mount path already
  // appended directly, so behaviour stays consistent.
  currentContent = props.content || "";
  waitContent = "";
  renderer?.appendContent(currentContent);
});

watch(
  () => props.content,
  () => {
    if (!renderer) return;
    const plan = planStreamUpdate(currentContent, waitContent, props.content || "");
    if (plan.kind === "diverged") {
      // Non-prefix jump (replace full-frame convergence, error recovery window, ...): the engine's replace full frame is the
      // authoritative final state — concatenated deltas are not guaranteed to equal it, so the frontend must not assume
      // "concatenation == authority".
      // The whole block must be set without animation here: clear + replaying all text through the typewriter is the direct
      // source of the user-visible "after a refresh it suddenly starts over" jitter.
      // Noise reduction: silently self-heal in production and only warn in development builds (import.meta.env is undefined
      // under the node test environment, hence the optional chaining fallback).
      if (import.meta.env?.DEV) {
        console.warn(
          "[MarkdownRenderer] content diverged; replaced without retyping",
          { previous: currentContent.length, next: plan.content.length },
        );
      }
      clearIntervalIfNeeded();
      htmlBlocks?.reset();
      renderer.clear();
      renderer.appendContent(plan.content);
      currentContent = plan.content;
      waitContent = "";
      // Already set in one go, so render() is skipped — otherwise smooth mode would re-enter the typewriter timer.
      return;
    }
    currentContent += plan.chunk;
    if (plan.flushNow != null) {
      // Too much content backed up: append everything at once (dropping the interpolation effect) and clear the queue.
      clearIntervalIfNeeded();
      renderer?.appendContent(plan.flushNow);
      waitContent = "";
      return;
    }
    waitContent = plan.waitContent;
    render();
  },
);

watch(() => props.smooth, () => render());

// Only re-resolve file links that depend on the current workspace; an explicit device URI keeps its own declaration.
// The sole-device fallback participates too: once the catalog loads (or collapses to one device),
// previously disabled links re-render as clickable — hence the computed dependency below.
watch([fileLinkFallbackDeviceId, () => props.baseDir], () => {
  if (!renderer || !containerRef.value || props.plain) return;
  for (const element of containerRef.value.querySelectorAll<HTMLElement>('[data-context-file-link="1"]')) {
    const href = element.dataset.sourceHref ?? "";
    const text = element.querySelector(".md-inline-link-text")?.textContent ?? "";
    element.outerHTML = renderMarkdownLink(href, text, { fallbackDeviceId: fileLinkFallbackDeviceId.value, basePath: props.baseDir });
  }
  for (const refresh of contextChipRefreshers) refresh();
});

onBeforeUnmount(() => {
  unmounted = true;
  hideElementPopover(referencePopoverOwner);
  clearIntervalIfNeeded();
  sanitizeObserver?.disconnect();
  sanitizeObserver = null;
  fileLinkObserver?.disconnect();
  fileLinkObserver = null;
  // Remove the desktop link click interceptor.
  if (linkClickHandler && containerRef.value) {
    containerRef.value.removeEventListener("click", linkClickHandler, { capture: true } as EventListenerOptions);
    linkClickHandler = null;
  }
  // Remove the file link click delegation.
  if (fileLinkClickHandler && containerRef.value) {
    containerRef.value.removeEventListener("click", fileLinkClickHandler, { capture: true } as EventListenerOptions);
    fileLinkClickHandler = null;
  }

  renderer?.destroy();
  renderer = null;
  // Unmount the micro apps mounted by fileComponent to prevent memory leaks.
  for (const app of mountedFileApps) {
    try { app.unmount(); } catch { /* 已卸载则忽略 */ }
  }
  mountedFileApps.length = 0;
  contextChipRefreshers.clear();
});
</script>

<style scoped>
.markdown-renderer-content { display: contents; }
.markdown-body {
  color: var(--md-color-text, var(--color-text-primary));
}
/* Inline code styling: excludes the library's block-level code element (code.md-code-content has no outer pre; up to 1.9
   the line-number column masked it, so it was never exposed; matching it would squeeze block code into 0.12em/0.38em small
   padding plus an extra border and background, in effect wrapping the code block in an "inline chip"). */
.markdown-body :deep(:not(pre) > code:not(.md-code-content)) {
  padding: 0.12em 0.38em;
  border: 1px solid var(--color-inline-code-border);
  border-radius: var(--radius-xs);
  background: var(--color-inline-code-bg);
  color: var(--color-inline-code-text);
  font-family: var(--font-mono, "SF Mono", Menlo, Consolas, monospace);
  font-size: var(--md-font-size-code, 0.9em);
  font-weight: 500;
}
/* Block-level code syntax colouring: uses the theme's --hljs-* variables (defined per light/dark theme), overriding the
   library's built-in Atom One Light (a light palette with insufficient contrast on dark cards). */
.markdown-body :deep(code.md-code-content.hljs) {
  background: transparent;
  color: var(--hljs-color, inherit);
}
.markdown-body :deep(.hljs-comment),
.markdown-body :deep(.hljs-quote) {
  color: var(--hljs-comment);
}
.markdown-body :deep(.hljs-keyword),
.markdown-body :deep(.hljs-selector-tag),
.markdown-body :deep(.hljs-literal) {
  color: var(--hljs-keyword);
}
.markdown-body :deep(.hljs-string),
.markdown-body :deep(.hljs-regexp),
.markdown-body :deep(.hljs-attribute) {
  color: var(--hljs-string);
}
.markdown-body :deep(.hljs-number),
.markdown-body :deep(.hljs-symbol),
.markdown-body :deep(.hljs-bullet) {
  color: var(--hljs-number);
}
.markdown-body :deep(.hljs-title),
.markdown-body :deep(.hljs-section),
.markdown-body :deep(.hljs-function) {
  color: var(--hljs-function);
}
.markdown-body :deep(.hljs-variable),
.markdown-body :deep(.hljs-template-variable),
.markdown-body :deep(.hljs-params) {
  color: var(--hljs-variable);
}
.markdown-body :deep(pre) {
  border-color: var(--color-code-block-border) !important;
  background: var(--color-code-block-bg) !important;
}
.markdown-body :deep(pre code) {
  background: transparent !important;
  color: var(--color-code-block-text) !important;
}
/* files block: drops the renderer's default large spacing and outer background so the file chips sit flush in the body flow. */
.markdown-body :deep(.md-files) {
  gap: var(--space-1);
  margin-top: var(--space-2);
  padding: 0;
  background: none;
}
.markdown-body :deep(.md-file-host) {
  padding: 0;
  background: none;
}
/* File/web references have no chip background. Web links keep ordinary inline flow;
   file links form one inline box so an icon cannot be stranded on a line of its own. */
.markdown-body :deep(a.md-inline-file-link),
.markdown-body :deep(a.md-inline-web-link),
.markdown-body :deep(span.md-inline-file-link) {
  display: inline;
  text-decoration: none;
}
.markdown-body :deep(a.md-inline-file-link),
.markdown-body :deep(a.md-inline-web-link) {
  color: var(--color-primary, #4176e6);
}
/* Keep short file references together; long labels wrap within the available width.
   Baseline alignment uses the label's first line even when the path spans multiple lines. */
.markdown-body :deep(a.md-inline-file-link),
.markdown-body :deep(span.md-inline-file-link) {
  display: inline-flex;
  align-items: baseline;
  max-width: 100%;
  vertical-align: baseline;
  font-weight: 400;
}
.markdown-body :deep(.md-inline-file-link > .md-inline-link-text) {
  min-width: 0;
  overflow-wrap: anywhere;
}
.markdown-body :deep(.md-inline-file-link > .md-inline-link-icon) {
  flex: none;
  /* Match the ordinary inline icon's -0.125em vertical alignment. */
  position: relative;
  top: 0.125em;
}
.markdown-body :deep(a.md-inline-file-link) { cursor: pointer; }
.markdown-body :deep(a.md-inline-file-link:hover) {
  color: var(--color-primary-dark, #3563c7);
  text-decoration: underline;
}
/* stat confirmed missing: greyed out and non-interactive (the same rule as MdFileChip's invalid state). */
/* 缺失的文件只降饱和、禁点击，字重保持与正常文件链接一致（否则同一段里粗细跳变，看起来像另一种元素） */
.markdown-body :deep(a.md-inline-file-link.is-missing) {
  color: var(--color-text-tertiary, #9e978d);
  cursor: not-allowed;
}
.markdown-body :deep(span.md-inline-file-link.is-static) { color: inherit; }
.markdown-body :deep(span.md-inline-file-link.is-unavailable) { opacity: 0.5; cursor: not-allowed; }
.markdown-body :deep(img.md-inline-link-icon),
.markdown-body :deep(svg.md-inline-link-icon) {
  width: 1em;
  height: 1em;
  /* Small symmetric left/right spacing: the icon does not touch the text when the link follows prose directly (no space in CJK). */
  margin-left: var(--space-0-75);
  margin-right: var(--space-0-75);
  vertical-align: -0.125em;
  object-fit: contain;
}
</style>
