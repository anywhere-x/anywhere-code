import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Session } from "electron";
import {
  DANGEROUS_DOWNLOAD_EXTENSIONS,
  installPermissionHandlers,
  isAllowedPermission,
  isDangerousDownloadFilename,
} from "../src/browser/permissions";

/**权限白名单：唯一放行 clipboard-sanitized-write，其余全部拒绝。 */
describe("isAllowedPermission", () => {
  it("仅放行 clipboard-sanitized-write", () => {
    assert.equal(isAllowedPermission("clipboard-sanitized-write"), true);
  });

  it("拒绝全部敏感权限（剪贴板读/定位/通知/媒体/设备/屏幕等）", () => {
    for (const permission of [
      "clipboard-read",
      "geolocation",
      "notifications",
      "media",
      "mediaKeySystem",
      "midi",
      "midiSysex",
      "hid",
      "serial",
      "usb",
      "display-capture",
      "fullscreen",
      "pointerLock",
      "keyboardLock",
      "openExternal",
      "idle-detection",
      "storage-access",
      "top-level-storage-access",
      "speaker-selection",
      "window-management",
      "fileSystem",
      "unknown",
      "",
    ]) {
      assert.equal(isAllowedPermission(permission), false, permission);
    }
  });

  it("精确匹配，大小写/前后缀变体不放行", () => {
    assert.equal(isAllowedPermission("CLIPBOARD-SANITIZED-WRITE"), false);
    assert.equal(isAllowedPermission("clipboard-sanitized-write "), false);
    assert.equal(isAllowedPermission("clipboard-read-sanitized"), false);
  });
});

/**危险下载扩展名判定：可执行载体拦截，普通文件放行。 */
describe("isDangerousDownloadFilename", () => {
  it("拦截可执行/安装器/脚本类扩展名（大小写不敏感）", () => {
    for (const name of [
      "setup.exe",
      "Installer.DMG",
      "update.pkg",
      "run.sh",
      "bootstrap.command",
      "Anywhere.app",
      "payload.msi",
      "script.bat",
      "evil.js",
      "macro.vbs",
      "payload.ps1",
      "tool.deb",
      "tool.rpm",
      "driver.run",
    ]) {
      assert.equal(isDangerousDownloadFilename(name), true, name);
    }
  });

  it("忽略结尾空白与点（Windows 隐藏扩展名技巧）", () => {
    assert.equal(isDangerousDownloadFilename("setup.exe "), true);
    assert.equal(isDangerousDownloadFilename("setup.exe."), true);
    assert.equal(isDangerousDownloadFilename("setup.exe... "), true);
  });

  it("普通文件放行：文档/压缩包/媒体/数据", () => {
    for (const name of [
      "report.pdf",
      "photo.JPG",
      "archive.zip",
      "data.json",
      "video.mp4",
      "screenshot.png",
      "README",
      ".bashrc",
      "notes.txt.",
    ]) {
      assert.equal(isDangerousDownloadFilename(name), false, name);
    }
  });

  it("以最终扩展名为准（伪装成文档的可执行仍被拦）", () => {
    assert.equal(isDangerousDownloadFilename("virus.jpg.exe"), true);
    assert.equal(isDangerousDownloadFilename("backup.tar.gz"), false);
  });

  it("拦截清单不误收普通扩展名", () => {
    for (const ext of ["exe", "dmg", "pkg", "sh", "command", "app"]) {
      assert.equal(DANGEROUS_DOWNLOAD_EXTENSIONS.has(ext), true, ext);
    }
    for (const ext of ["txt", "pdf", "zip", "gz", "png", "json"]) {
      assert.equal(DANGEROUS_DOWNLOAD_EXTENSIONS.has(ext), false, ext);
    }
  });
});

/**handler 安装：mock session 上断言三类 setter 均被调用且行为符合 deny-by-default。 */
describe("installPermissionHandlers", () => {
  type Handler = (...args: unknown[]) => unknown;

  function makeFakeSession(): { ses: Session; handlers: Record<string, Handler | undefined> } {
    const handlers: Record<string, Handler | undefined> = {};
    const ses = {
      setPermissionRequestHandler(h: Handler) {
        handlers.request = h;
      },
      setPermissionCheckHandler(h: Handler) {
        handlers.check = h;
      },
      setDevicePermissionHandler(h: Handler) {
        handlers.device = h;
      },
    };
    return { ses: ses as unknown as Session, handlers };
  }

  it("在 session 上安装 request/check/device 三类 handler", () => {
    const { ses, handlers } = makeFakeSession();
    installPermissionHandlers(ses, "app-main");
    assert.equal(typeof handlers.request, "function", "应安装 setPermissionRequestHandler");
    assert.equal(typeof handlers.check, "function", "应安装 setPermissionCheckHandler");
    assert.equal(typeof handlers.device, "function", "应安装 setDevicePermissionHandler");
  });

  it("request handler：白名单回调 true，其余回调 false 并记日志", () => {
    const { ses, handlers } = makeFakeSession();
    installPermissionHandlers(ses, "app-main");
    assert.equal(typeof handlers.request, "function", "应安装 setPermissionRequestHandler");

    const calls: boolean[] = [];
    const cb = (granted: boolean) => calls.push(granted);
    const wc = {} as never;
    handlers.request!(wc, "clipboard-sanitized-write", cb, { requestingUrl: "https://a.test/x" });
    handlers.request!(wc, "clipboard-read", cb, { requestingUrl: "https://evil.test/pwn" });
    handlers.request!(wc, "geolocation", cb, { requestingUrl: "https://evil.test/pwn" });
    assert.deepEqual(calls, [true, false, false]);
  });

  it("request handler：拒绝时日志含权限名与来源站点，不记录路径或会话标签，放行时不记", () => {
    const { ses, handlers } = makeFakeSession();
    installPermissionHandlers(ses, "browser:s1");
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const cb = () => {};
      const wc = {} as never;
      handlers.request!(wc, "clipboard-read", cb, { requestingUrl: "https://evil.test/pwn" });
      handlers.request!(wc, "clipboard-sanitized-write", cb, { requestingUrl: "https://a.test" });
    } finally {
      console.log = orig;
    }
    assert.equal(lines.length, 1, "仅拒绝那次记日志");
    assert.match(lines[0], /clipboard-read/);
    assert.match(lines[0], /https:\/\/evil\.test/);
    assert.doesNotMatch(lines[0], /\/pwn/);
    assert.doesNotMatch(lines[0], /browser:s1/);
  });

  it("check handler：白名单返回 true，其余返回 false（同步布尔）", () => {
    const { ses, handlers } = makeFakeSession();
    installPermissionHandlers(ses, "app-main");
    assert.equal(typeof handlers.check, "function", "应安装 setPermissionCheckHandler");

    const wc = {} as never;
    const details = { requestingUrl: "https://a.test/page", isMainFrame: true };
    assert.equal(handlers.check!(wc, "clipboard-sanitized-write", "https://a.test", details), true);
    assert.equal(handlers.check!(wc, "notifications", "https://a.test", details), false);
    assert.equal(handlers.check!(wc, "media", "https://a.test", { mediaType: "video", isMainFrame: true }), false);
  });

  it("device handler：WebHID/WebSerial/WebUSB 一律 false 并记日志", () => {
    const { ses, handlers } = makeFakeSession();
    installPermissionHandlers(ses, "app-main");
    assert.equal(typeof handlers.device, "function", "应安装 setDevicePermissionHandler");

    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      for (const deviceType of ["hid", "serial", "usb"] as const) {
        assert.equal(
          handlers.device!({ deviceType, origin: "https://evil.test", device: {} }),
          false,
          deviceType,
        );
      }
    } finally {
      console.log = orig;
    }
    assert.equal(lines.length, 3);
    assert.match(lines.join("\n"), /usb/);
    assert.match(lines.join("\n"), /https:\/\/evil\.test/);
  });
});

describe("权限诊断只输出白名单信息", () => {
  it("request/check/device不记录URL私有部分或动态session标签", () => {
    const handlers: Record<string, (...args: any[]) => any> = {};
    const ses = {
      setPermissionRequestHandler: (fn: (...args: any[]) => any) => { handlers.request = fn; },
      setPermissionCheckHandler: (fn: (...args: any[]) => any) => { handlers.check = fn; },
      setDevicePermissionHandler: (fn: (...args: any[]) => any) => { handlers.device = fn; },
    } as unknown as Session;
    const messages: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { messages.push(args.join(" ")); };
    const sentinel = "DIAGNOSTIC_PRIVATE_SENTINEL";
    const url = `https://${sentinel}:${sentinel}@fixture.invalid/${sentinel}?token=${sentinel}#${sentinel}`;
    try {
      installPermissionHandlers(ses, sentinel);
      let granted = true;
      handlers.request(null, "notifications", (allowed: boolean) => { granted = allowed; }, { requestingUrl: url });
      assert.equal(granted, false);
      assert.equal(handlers.check(null, "geolocation", url, { requestingUrl: url }), false);
      assert.equal(handlers.device({ deviceType: "usb", origin: url }), false);
      assert.equal(messages.length, 3);
      assert.ok(messages.every((line) => !line.includes(sentinel)));
      assert.ok(messages.every((line) => line.includes("fixture.invalid")));
    } finally { console.log = original; }
  });
});
