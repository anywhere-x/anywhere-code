import { createHtmlComponent, type ComponentFactory } from "@anywhere-x/markdown-renderer";

// A wheel gesture can scroll an ancestor of an iframe without bubbling across the
// document boundary. Relay only its intent. Chromium still performs the actual scroll.
function wheelScript(channel: string): string {
  return `<script>((channel) => {
    document.currentScript.remove();
    const post = parent.postMessage.bind(parent);
    window.addEventListener('wheel', event => {
      if (!event.isTrusted || event.defaultPrevented || event.ctrlKey || !event.deltaY) return;
      for (const el of event.composedPath()) {
        if (!(el instanceof Element)) continue;
        const style = getComputedStyle(el);
        if (el !== document.scrollingElement && !['auto','scroll','overlay'].includes(style.overflowY)) continue;
        if (style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') return;
        if (event.deltaY < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return;
      }
      post({channel, deltaMode:event.deltaMode, deltaY:event.deltaY}, '*');
    }, {passive:false});
  })(${JSON.stringify(channel)});</script>`;
}

export function scrollableHtmlComponent(): ComponentFactory {
  const html = createHtmlComponent();
  return { ...html, async mount(target, code, context) {
    const channel = crypto.randomUUID();
    const mounted = await html.mount(target, { ...code, text: wheelScript(channel) + code.text }, context);
    const frame = target.querySelector('iframe');
    const forward = (event: MessageEvent) => {
      if (!frame?.isConnected || event.source !== frame.contentWindow || event.origin !== 'null' || event.data?.channel !== channel) return;
      const { deltaY, deltaMode } = event.data;
      if (!Number.isFinite(deltaY) || ![0,1,2].includes(deltaMode)) return;
      frame.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY, deltaMode }));
    };
    window.addEventListener('message', forward);
    return { ...mounted, destroy() {
      window.removeEventListener('message', forward);
      mounted?.destroy?.();
    } };
  } };
}
