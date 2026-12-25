/// <reference types="vite/client" />

interface ElectronWebviewElement extends HTMLElement {
  getWebContentsId(): number;
  canGoBack(): boolean;
  canGoForward(): boolean;
  isDevToolsOpened(): boolean;
}

interface ElectronWebviewEvent extends Event {
  url?: string;
  title?: string;
  isMainFrame?: boolean;
  errorCode?: number;
  errorDescription?: string;
  validatedURL?: string;
}

declare global {
  interface HTMLElementTagNameMap {
    webview: ElectronWebviewElement;
  }

  namespace JSX {
    interface IntrinsicElements {
      webview: Record<string, unknown>;
    }
  }
}

declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<Record<string, never>, Record<string, never>, unknown>;
  export default component;
}
