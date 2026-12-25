import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type {
  BrowserGuestAttachRequest,
  BrowserGuestControl,
  BrowserGuestManager,
  BrowserGuestSurfaceStable,
} from "./guest-manager";

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function sid(value: unknown): string | null {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value) ? value : null;
}

function integer(value: unknown, min: number, max: number): number | null {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= min
    && value <= max
    ? value
    : null;
}

export function assertMainWindowSender(
  event: IpcMainInvokeEvent,
  getMainWindow: () => BrowserWindow | null,
): void {
  const win = getMainWindow();
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    throw new Error("浏览器 IPC 只接受当前主窗口 renderer");
  }
}

export function setupBrowserIpc(
  manager: BrowserGuestManager,
  getMainWindow: () => BrowserWindow | null,
): void {
  const secure = <T extends unknown[]>(
    handler: (event: IpcMainInvokeEvent, ...args: T) => unknown,
  ) => (event: IpcMainInvokeEvent, scopeId: unknown, ...args: T) => {
    assertMainWindowSender(event, getMainWindow);
    manager.assertScopeId(scopeId);
    return handler(event, ...args);
  };

  ipcMain.handle("anywhere:browser-guest:user-scope", (event, userId: unknown) => {
    assertMainWindowSender(event, getMainWindow);
    if (userId !== null && (typeof userId !== "string" || !userId)) throw new Error("非法浏览器账号");
    return manager.setUserScope(event.sender, userId);
  });

  ipcMain.handle("anywhere:browser-guest:intent", secure((event, sessionId: unknown) => {
    const id = sid(sessionId);
    if (!id) throw new Error("非法会话 id");
    return manager.createIntent(event.sender, id);
  }));

  ipcMain.handle("anywhere:browser-guest:snapshot", secure(() => manager.snapshot()));

  ipcMain.handle("anywhere:browser-tab:new", secure((_event, sessionId: unknown, url: unknown) => {
    const id = sid(sessionId);
    if (!id || (url !== undefined && typeof url !== "string")) throw new Error("非法 browser tab 请求");
    return manager.createTab(id, url as string | undefined);
  }));

  ipcMain.handle("anywhere:browser-tab:close", secure((_event, sessionId: unknown, tabId: unknown) => {
    const id = sid(sessionId);
    const tab = sid(tabId);
    if (!id || !tab) throw new Error("非法 browser tab 请求");
    return manager.closeTab(id, tab);
  }));

  ipcMain.handle("anywhere:browser-guest:attach", secure((event, input: unknown) => {
    const raw = input && typeof input === "object" ? input as Record<string, unknown> : {};
    const request: BrowserGuestAttachRequest = {
      sessionId: sid(raw.sessionId) ?? "",
      generation: integer(raw.generation, 1, Number.MAX_SAFE_INTEGER) ?? 0,
      partition: typeof raw.partition === "string" ? raw.partition : "",
      webContentsId: integer(raw.webContentsId, 1, Number.MAX_SAFE_INTEGER) ?? 0,
    };
    if (!request.sessionId || !request.generation || !request.partition || !request.webContentsId) {
      throw new Error("非法 guest attach 请求");
    }
    return manager.attachReady(event.sender, request);
  }));

  ipcMain.handle(
    "anywhere:browser-guest:detach",
    secure((event, sessionId: unknown, expectedGeneration: unknown) => {
      const id = sid(sessionId);
      const generation = integer(expectedGeneration, 1, Number.MAX_SAFE_INTEGER);
      if (!id || generation === null) throw new Error("非法 guest detach 请求");
      return manager.detach(event.sender, id, generation);
    }),
  );

  ipcMain.handle(
    "anywhere:browser-guest:navigate",
    secure((event, sessionId: unknown, expectedGeneration: unknown, url: unknown) => {
      const id = sid(sessionId);
      const generation = integer(expectedGeneration, 1, Number.MAX_SAFE_INTEGER);
      if (!id || generation === null || typeof url !== "string") {
        throw new Error("非法 guest navigate 请求");
      }
      return manager.navigateFromRenderer(event.sender, id, generation, url);
    }),
  );

  ipcMain.handle(
    "anywhere:browser-guest:control",
    secure((event, sessionId: unknown, expectedGeneration: unknown, action: unknown) => {
      const id = sid(sessionId);
      const generation = integer(expectedGeneration, 1, Number.MAX_SAFE_INTEGER);
      const controls = new Set<BrowserGuestControl>(["back", "forward", "reload", "devtools"]);
      if (!id || generation === null || typeof action !== "string"
        || !controls.has(action as BrowserGuestControl)) {
        throw new Error("非法 guest control 请求");
      }
      return manager.control(event.sender, id, generation, action as BrowserGuestControl);
    }),
  );

  ipcMain.handle(
    "anywhere:browser-guest:inspect",
    secure((event, sessionId: unknown, expectedGeneration: unknown, x: unknown, y: unknown) => {
      const id = sid(sessionId);
      const generation = integer(expectedGeneration, 1, Number.MAX_SAFE_INTEGER);
      if (!id || generation === null || typeof x !== "number" || typeof y !== "number") {
        throw new Error("非法 guest inspect 请求");
      }
      return manager.inspectAt(event.sender, id, generation, x, y);
    }),
  );

  ipcMain.handle(
    "anywhere:browser-guest:capture",
    secure((event, sessionId: unknown, expectedGeneration: unknown) => {
      const id = sid(sessionId);
      const generation = integer(expectedGeneration, 1, Number.MAX_SAFE_INTEGER);
      if (!id || generation === null) throw new Error("非法 guest capture 请求");
      return manager.captureForRenderer(event.sender, id, generation);
    }),
  );

  ipcMain.handle("anywhere:browser-guest:surface-stable", secure((event, input: unknown) => {
    const raw = input && typeof input === "object" ? input as Record<string, unknown> : {};
    const viewport = raw.viewport && typeof raw.viewport === "object"
      ? raw.viewport as Record<string, unknown>
      : {};
    const kind = raw.kind === "panel" || raw.kind === "preview" || raw.kind === "agent"
      ? raw.kind
      : null;
    const stable: BrowserGuestSurfaceStable = {
      sessionId: sid(raw.sessionId) ?? "",
      generation: integer(raw.generation, 1, Number.MAX_SAFE_INTEGER) ?? 0,
      requestId: integer(raw.requestId, 1, Number.MAX_SAFE_INTEGER) ?? 0,
      leaseId: typeof raw.leaseId === "string" ? raw.leaseId : null,
      kind: kind ?? "panel",
      ...(raw.takeover === true ? { takeover: true } : {}),
      viewport: {
        width: integer(viewport.width, 1, 7680) ?? 0,
        height: integer(viewport.height, 1, 4320) ?? 0,
      },
    };
    if (!stable.sessionId || !stable.generation || !stable.requestId || !kind
      || !stable.viewport.width || !stable.viewport.height
      || (kind !== "panel" && !stable.leaseId)) {
      throw new Error("非法 guest surface stable 请求");
    }
    return manager.surfaceStable(event.sender, stable);
  }));

  ipcMain.handle(
    "anywhere:browser-guest:panel-active",
    secure((event, sessionId: unknown, expectedGeneration: unknown, active: unknown) => {
      const id = sid(sessionId);
      const generation = integer(expectedGeneration, 1, Number.MAX_SAFE_INTEGER);
      if (!id || generation === null || typeof active !== "boolean") {
        throw new Error("非法 guest panel active 请求");
      }
      manager.setPanelActive(event.sender, id, generation, active);
    }),
  );

  ipcMain.handle(
    "anywhere:browser:preview-start",
    secure((event, sessionId: unknown, expectedGeneration: unknown, opts: unknown) => {
      const id = sid(sessionId);
      const generation = integer(expectedGeneration, 1, Number.MAX_SAFE_INTEGER);
      const raw = opts && typeof opts === "object" ? opts as Record<string, unknown> : {};
      if (!id || generation === null) throw new Error("非法 preview start 请求");
      return manager.previewStart(event.sender, id, generation, {
        maxEdge: integer(raw.maxEdge, 80, 640) ?? 400,
        quality: integer(raw.quality, 30, 92) ?? 70,
      });
    }),
  );

  ipcMain.handle(
    "anywhere:browser:preview-stop",
    secure((event, sessionId: unknown, expectedGeneration: unknown, leaseId: unknown) => {
      const id = sid(sessionId);
      const generation = integer(expectedGeneration, 1, Number.MAX_SAFE_INTEGER);
      if (!id || generation === null) throw new Error("非法 preview stop 请求");
      return manager.previewStop(
        event.sender,
        id,
        generation,
        typeof leaseId === "string" ? leaseId : undefined,
      );
    }),
  );

  ipcMain.handle("anywhere:browser:destroy", secure(async (_event, sessionId: unknown) => {
    const id = sid(sessionId);
    if (!id) throw new Error("非法会话 id");
    await manager.destroy(id);
    return true;
  }));
}
