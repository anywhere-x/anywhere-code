import type { CodeBlockFactory, ComponentFactory, ComponentHandle, FileRefCallbacks, Renderer } from "@anywhere-x/markdown-renderer";
import { watch } from "vue";
import { parseEmbeddedFileLocation } from "../../utils/markdownShow";
import { t } from "../../composables/useLocale";
import { readHtmlAction } from "../../../../backend/src/services/html-action";
import type { HtmlAnswers, HtmlInfo } from "../../view/htmlAnswer";

// Run before the card's scripts. Keep the port private and capture the browser's trusted click
// before the document can replace DOM methods. A raw parent.postMessage cannot submit a reply.
function bootstrap(channel: string, initial: HtmlInfo): string {
  const args = JSON.stringify(JSON.stringify([channel, initial])).replaceAll("<", "\\u003c");
  // The bound fieldset groups controls. Zero specificity lets the template choose its own border.
  return `<style>:where(fieldset[data-anywhere-controls]) { border: 0; }</style>
  <script>(([channel, info]) => {
    document.currentScript.remove();
    const {port1, port2} = new MessageChannel();
    const send = port1.postMessage.bind(port1);
    const phase = Object.getOwnPropertyDescriptor(Event.prototype, 'eventPhase').get;
    const dispatching = Function.call.bind(phase);
    const stringify = JSON.stringify;
    const copy = structuredClone.bind(window);
    let click;
    window.addEventListener('click', e => { if (e.isTrusted) click = e; }, true);
    let sync;
    function submit(text, data, html) {
      if (info.status !== 'open' || !click || !dispatching(click)) return false;
      click = undefined;
      let payload;
      try { payload = stringify({text, data, html}); } catch { return false; }
      if (payload.length > 32768) return false;
      send(payload);
      return true;
    }
    function bind({initial = null, render, text, result}) {
      const button = document.querySelector('button[data-anywhere-confirm]');
      if (!button || sync) throw new Error('Expected one card and a confirmation button');
      const fields = button.closest('fieldset');
      fields?.setAttribute('data-anywhere-controls', '');
      const root = document.documentElement;
      // A persisted JSON object can return with its keys reordered.
      const key = value => stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
      let draft = copy(initial), last;
      sync = () => {
        const status = info.status;
        const value = status === 'answered' ? info.data : status === 'skipped' ? null : draft;
        const locked = status !== 'open';
        if (root.dataset.anywhereStatus !== status) root.dataset.anywhereStatus = status;
        if (fields) fields.disabled = locked;
        button.disabled = locked || value == null;
        button.hidden = status === 'answered' || status === 'skipped';
        const next = key(value);
        if (next === last) return;
        last = next;
        render(copy(value));
      };
      button.addEventListener('click', event => {
        event.preventDefault();
        if (!event.isTrusted || draft == null || info.status !== 'open') return;
        const display = result?.(copy(draft));
        const message = result ? display?.text : text(copy(draft));
        if (typeof message === 'string' && message.trim() && submit(message, draft, display?.html)) button.disabled = true;
      });
      // Finish the template's synchronous setup before the first render. An initial
      // placeholder drawn after bind() must not overwrite an already restored answer.
      queueMicrotask(sync);
      return value => {
        if (info.status !== 'open') return;
        draft = copy(value);
        sync();
      };
    }
    Object.defineProperties(window, {
      anywhere_card: { value: bind },
      anywhere_info: { value: () => copy(info) },
      anywhere_action: { value: (value, state) => state === undefined ? submit(undefined, value) : submit(value, state) }
    });
    port1.onmessage = e => {
      info = e.data;
      sync?.();
      window.dispatchEvent(new Event('anywhere_info_change'));
    };
    parent.postMessage({type:'anywhere:html-ready', channel}, '*', [port2]);
  })(JSON.parse(${args}));</script>`;
}

function interactive(factory: ComponentFactory, answers: HtmlAnswers, answerId: () => string | undefined, block: number, fileSha256?: string): ComponentFactory {
  return { ...factory, async mount(target, code, context) {
    const channel = crypto.randomUUID();
    const info = (): HtmlInfo => {
      const id = answerId();
      return id ? answers.info(id, block, fileSha256) : { status: "unavailable" };
    };
    const handle = await factory.mount(target, { ...code, text: bootstrap(channel, info()) + code.text }, context);
    const frame = target.querySelector("iframe");
    let port: MessagePort | undefined;
    const update = () => port?.postMessage(JSON.parse(JSON.stringify(info())));
    const stop = watch(() => JSON.stringify(info()), update);
    const connect = (event: MessageEvent) => {
      if (!frame || event.source !== frame.contentWindow || event.origin !== "null" || event.data?.type !== "anywhere:html-ready"
        || event.data.channel !== channel || !event.ports[0] || port) return;
      window.removeEventListener("message", connect);
      port = event.ports[0];
      port.onmessage = async ({ data }) => {
        if (!frame.isConnected || info().status !== "open" || typeof data !== "string" || data.length > 32768) return;
        let value: { text?: unknown; html?: unknown; data: unknown };
        try { value = JSON.parse(data); } catch { return; }
        const action = readHtmlAction({ ...value, answer_id: answerId(), block, file_sha256: fileSha256 });
        if (action) await answers.submit(action);
        update();
      };
      update();
    };
    window.addEventListener("message", connect);
    return { ...handle, destroy() {
      stop();
      window.removeEventListener("message", connect);
      port?.close();
      handle?.destroy?.();
    } };
  } };
}

/** Hash the same text that will run, before adding the bridge. No second file read on confirmation. */
function showCard(files: FileRefCallbacks, html: ComponentFactory, answers: HtmlAnswers,
  answerId: () => string | undefined, block: number): ComponentFactory {
  return { mode: "preview", awaitComplete: true, mount(target, code, context) {
    let destroyed = false;
    let handle: ComponentHandle | undefined;
    let stop: (() => void) | undefined;
    const load = async () => {
      const symbol = code.text.trim();
      const description = await files.getFileDescription(symbol);
      if (destroyed) return;
      if (files.maxRefFileSize != null && description.fileSize > files.maxRefFileSize) {
        handle = files.fileComponent?.(target, symbol) || undefined;
        return;
      }
      const text = await files.getFileContent(symbol);
      if (destroyed) return;
      const bytes = new TextEncoder().encode(text);
      if (files.maxRefFileSize != null && bytes.length > files.maxRefFileSize) {
        handle = files.fileComponent?.(target, symbol) || undefined;
        return;
      }
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      if (destroyed) return;
      const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
      // Check before mounting any file scripts, and again when a live answer becomes durable.
      stop = watch(() => {
        const id = answerId();
        return id ? answers.info(id, block, digest).status === "changed" : undefined;
      }, changed => {
        handle?.destroy?.();
        handle = undefined;
        target.replaceChildren();
        if (changed === undefined) return;
        if (changed) {
          const notice = document.createElement("div");
          notice.setAttribute("role", "status");
          notice.textContent = t("chat.markdown.htmlChanged");
          target.append(notice);
          return;
        }
        handle = context.renderer.defaultCodeBlock(target, {
          code: { lang: "html", complete: true, text, raw: text },
          component: interactive(html, answers, answerId, block, digest),
        }, context) || undefined;
      }, { immediate: true });
    };
    void load().catch(error => {
      if (!destroyed) target.textContent = error instanceof Error ? error.message : String(error);
    });
    return { resize: () => handle?.resize?.(), destroy() { destroyed = true; stop?.(); handle?.destroy?.(); } };
  } };
}

/** Allocate in answer order, before async reads. Files and inline cards have independent ordinals. */
export function answerCodeBlocks(root: () => Renderer | undefined | null, answers: HtmlAnswers,
  answerId: () => string | undefined, files: FileRefCallbacks) {
  let ordinal = 0, fileOrdinal = 0;
  const codeBlock: CodeBlockFactory = (target, block, context) => {
    if (context.renderer === root() && block.component && block.code.complete) {
      if (block.code.lang === "html") {
        block = { ...block, component: interactive(block.component, answers, answerId, ordinal++) };
      } else if (block.code.lang === "show" && parseEmbeddedFileLocation(block.code.text)?.path.toLowerCase().endsWith(".html")) {
        const html = context.renderer.registry.get("html");
        if (html) block = { ...block, component: showCard(files, html, answers, answerId, fileOrdinal++) };
      }
    }
    return context.renderer.defaultCodeBlock(target, block, context);
  };
  return { codeBlock, reset() { ordinal = fileOrdinal = 0; } };
}
