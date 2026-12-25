/**
 * Session-level event bus — ChatView provides one instance, child components inject it to
 * subscribe/dispatch.
 *
 * Purpose: decouple cross-layer communication, e.g. clicking an attachment chip in a message → the
 * file panel opens the file, without threading props/emit through every level.
 * Scope: a single ChatView instance (one session page); ChatView rebuilds the bus when switching
 * sessions.
 *
 * A hand-rolled minimal emitter, no mitt (to avoid the dependency). Built on
 * Map<event, Set<handler>>.
 */

import { inject, provide, type InjectionKey } from "vue";
export type { BrowserAnnotationInput, ConversationAnnotationInput } from "../types/browserAnnotations";

type Handler<T = unknown> = (payload: T) => void;

/** Payloads for browser element references. The descriptor remains the model-readable source of truth. */
export interface BrowserElementPickedPayload {
  descriptor: string;
  tabId?: string;
  generation?: number;
}

export interface BrowserElementConsumedPayload {
  descriptor?: string;
  tabId?: string;
}

export interface SessionBus {
  on: <T = unknown>(event: string, handler: Handler<T>) => () => void;
  emit: <T = unknown>(event: string, payload: T) => void;
}

/** Session-level event names declared in one place (to avoid typos). */
export const SESSION_BUS_EVENTS = {
  /** Open a file / reveal a directory. payload: { deviceId: string; path: string; isDir?: boolean } */
  openFile: "open-file",
  /** Bring up the right panel and switch to the files tab. No payload. */
  focusDockFiles: "focus-dock-files",
  /** Open a Markdown web/HTML link in a real browser tab and reveal it. payload: { sessionId: string; url: string }. */
  openBrowserLink: "open-browser-link",
  /** Bring up a browser page (desktop). Optional payload: { sessionId?, tabId?, guestId? }. */
  focusDockBrowser: "focus-dock-browser",
  /** Browser element selection finished → insert an @element token into the input. */
  browserElementPicked: "browser-element-picked",
  /** Confirmed browser annotation with its framed screenshot; payload: BrowserAnnotationInput. */
  browserAnnotationCreated: "browser-annotation-created",
  /** Confirmed conversation text annotation (assistant reply selection); payload: ConversationAnnotationInput. */
  conversationAnnotationCreated: "conversation-annotation-created",
  /** Composer acceptance/rejection; payload: BrowserAnnotationResult. */
  browserAnnotationResult: "browser-annotation-result",
  /** One selected element token was consumed; payload identifies its source tab when available. */
  browserElementConsumed: "browser-element-consumed",
  /**
   * File panel selection hint → insert an @content token into the input.
   * payload: { deviceId, filename, path, payload } (payload is the output of encodeContentPayload)
   */
  contentRefPicked: "content-ref-picked",
  /** Collapse the right panel. No payload. */
  collapseDock: "collapse-dock",
} as const;

function createBus(): SessionBus {
  const map = new Map<string, Set<Handler>>();
  return {
    on(event, handler) {
      let set = map.get(event);
      if (!set) {
        set = new Set();
        map.set(event, set);
      }
      set.add(handler as Handler);
      return () => set!.delete(handler as Handler);
    },
    emit(event, payload) {
      const set = map.get(event);
      if (!set) return;
      for (const h of set) {
        try {
          (h as Handler)(payload);
        } catch (err) {
          console.error(`[sessionBus] handler for "${event}" threw:`, err);
        }
      }
    },
  };
}

export const SESSION_BUS_KEY: InjectionKey<SessionBus> = Symbol("session-bus");

/** Called by ChatView: create and provide a session bus. Returns the instance so ChatView can subscribe itself. */
export function provideSessionBus(): SessionBus {
  const bus = createBus();
  provide(SESSION_BUS_KEY, bus);
  return bus;
}

/** Called by child components: inject the session bus (returns null outside a session context). */
export function useSessionBus(): SessionBus | null {
  return inject(SESSION_BUS_KEY, null);
}
