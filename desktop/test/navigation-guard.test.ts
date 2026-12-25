import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WebContents } from "electron";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import {
  installMainWindowGuards,
  isAllowedMainFrameNavigation,
  isExternalBrowserUrl,
  mainAppOrigin,
} from "../src/navigation-guard";

/**
 * 主窗口导航守卫单测：preload 桥随窗口 origin 走——顶层导航/新窗口一旦
 * 落到远端页面，凭据保险箱与浏览器控制即整体泄漏。守卫必须把窗口钉死在
 * 本应用后端 origin，外链一律转系统浏览器。
 */

const PORT = 37241;
const LOADING_PAGE = path.join(os.tmpdir(), "anywhere-navigation-fixture", "loading.html");
const NAV_OPTS = { backendPort: PORT, loadingPagePath: LOADING_PAGE };

describe("isExternalBrowserUrl", () => {
  it("http/https 放行（转系统浏览器）", () => {
    assert.equal(isExternalBrowserUrl("https://example.com/a?b=1"), true);
    assert.equal(isExternalBrowserUrl("http://127.0.0.1:8080/x"), true);
    assert.equal(isExternalBrowserUrl("HTTP://EXAMPLE.COM"), true);
  });

  it("其余 scheme 一律拒绝", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>1</script>",
      "about:blank",
      "chrome://settings",
      "vbscript:x",
      "mailto:a@b.c",
      "not a url",
      "",
    ]) {
      assert.equal(isExternalBrowserUrl(url), false, url);
    }
  });
});

describe("isAllowedMainFrameNavigation", () => {
  it("产品后端 origin 任意路径放行（SPA 路由自由）", () => {
    assert.equal(
      isAllowedMainFrameNavigation(`http://127.0.0.1:${PORT}/`, NAV_OPTS),
      true,
    );
    assert.equal(
      isAllowedMainFrameNavigation(`http://127.0.0.1:${PORT}/chat/s1?x=1#hash`, NAV_OPTS),
      true,
    );
  });

  it("其他端口/主机/协议拒绝——preload 桥不得暴露给外部 origin", () => {
    for (const url of [
      "http://127.0.0.1:9999/",
      "http://localhost:37241/",
      "https://127.0.0.1:37241/",
      "https://evil.example.com/",
      "http://evil.example.com/",
      "file:///Users/test/.anywhere/other.html",
      "data:text/html,<script>window.anywhereDesktop</script>",
      "javascript:alert(1)",
      "",
    ]) {
      assert.equal(isAllowedMainFrameNavigation(url, NAV_OPTS), false, url);
    }
  });

  it("启动过渡页 file:// 是唯一文件例外（仅限该文件）", () => {
    assert.equal(
      isAllowedMainFrameNavigation(pathToFileURL(LOADING_PAGE).href, NAV_OPTS),
      true,
    );
    // 同目录其他文件（如 loading-logo.png）不放行。
    assert.equal(
      isAllowedMainFrameNavigation(
        pathToFileURL(LOADING_PAGE.replace("loading.html", "loading-logo.png")).href,
        NAV_OPTS,
      ),
      false,
    );
  });

  it("端口号参与判定（backendPort 变化后旧 origin 失效）", () => {
    assert.equal(
      isAllowedMainFrameNavigation(`http://127.0.0.1:${PORT}/`, {
        backendPort: PORT + 1,
        loadingPagePath: LOADING_PAGE,
      }),
      false,
    );
  });

  it("mainAppOrigin 拼装", () => {
    assert.equal(mainAppOrigin(PORT), `http://127.0.0.1:${PORT}`);
  });
});

/** mock webContents：捕获两类守卫回调（写入 state，返回同一对象保证实时可读）。 */
function makeFakeWebContents(): {
  wc: WebContents;
  windowOpenHandler: (details: { url: string }) => { action: string };
  willNavigate: (event: { prevented: boolean; preventDefault(): void }, url: string) => void;
} {
  const state = {
    // 占位实现：未安装守卫的用例误触发时直接断言失败。
    windowOpenHandler: (_details: { url: string }): { action: string } => {
      throw new Error("守卫未安装");
    },
    willNavigate: (_event: { prevented: boolean; preventDefault(): void }, _url: string): void => {
      throw new Error("守卫未安装");
    },
    wc: undefined as unknown as WebContents,
  };
  state.wc = {
    setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) {
      state.windowOpenHandler = handler;
    },
    on(event: string, handler: (event: { prevented: boolean; preventDefault(): void }, url: string) => void) {
      if (event === "will-navigate") state.willNavigate = handler;
    },
  } as unknown as WebContents;
  return state;
}

describe("installMainWindowGuards", () => {
  it("http/https 新窗口请求：deny 并转系统浏览器打开", () => {
    const fake = makeFakeWebContents();
    const opened: string[] = [];
    installMainWindowGuards(fake.wc, { ...NAV_OPTS, openExternal: (u) => opened.push(u) });
    const result = fake.windowOpenHandler({ url: "https://example.com/doc" });
    assert.deepEqual(result, { action: "deny" }, "绝不在应用内开新 Electron 窗口");
    assert.deepEqual(opened, ["https://example.com/doc"]);
  });

  it("危险 scheme 新窗口请求：deny 且不外开", () => {
    const fake = makeFakeWebContents();
    const opened: string[] = [];
    installMainWindowGuards(fake.wc, { ...NAV_OPTS, openExternal: (u) => opened.push(u) });
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x"]) {
      const result = fake.windowOpenHandler({ url });
      assert.deepEqual(result, { action: "deny" }, url);
    }
    assert.deepEqual(opened, [], "危险 scheme 不转系统浏览器");
  });

  it("顶层导航：后端 origin 放行（不 preventDefault）", () => {
    const fake = makeFakeWebContents();
    installMainWindowGuards(fake.wc, { ...NAV_OPTS, openExternal: () => {} });
    const event = {
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
    };
    fake.willNavigate(event, `http://127.0.0.1:${PORT}/some/route`);
    assert.equal(event.prevented, false, "应用 origin 导航放行");
  });

  it("顶层导航：远端/越界导航被 preventDefault 拦截", () => {
    const fake = makeFakeWebContents();
    installMainWindowGuards(fake.wc, { ...NAV_OPTS, openExternal: () => {} });
    for (const url of ["https://evil.example.com/", "http://127.0.0.1:1/", "file:///tmp/x.html"]) {
      const event = {
        prevented: false,
        preventDefault() {
          this.prevented = true;
        },
      };
      fake.willNavigate(event, url);
      assert.equal(event.prevented, true, url);
    }
  });
});

it("导航和外开失败诊断不记录URL私有字段或异常正文", async () => {
  const fake = makeFakeWebContents();
  const sentinel = "DIAGNOSTIC_PRIVATE_SENTINEL";
  const url = `https://${sentinel}:${sentinel}@fixture.invalid/${sentinel}?token=${sentinel}#${sentinel}`;
  const lines: string[] = [];
  const warn = console.warn, error = console.error;
  let logged!: () => void;
  const failure = new Promise<void>((resolve) => { logged = resolve; });
  console.warn = (...args) => { lines.push(args.join(" ")); };
  console.error = (...args) => { lines.push(args.join(" ")); logged(); };
  try {
    installMainWindowGuards(fake.wc, { ...NAV_OPTS, openExternal: async () => { throw new Error(sentinel); } });
    assert.deepEqual(fake.windowOpenHandler({ url }), { action: "deny" });
    assert.deepEqual(fake.windowOpenHandler({ url: `data:text/html,${sentinel}` }), { action: "deny" });
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    fake.willNavigate(event, url);
    assert.equal(event.prevented, true);
    await failure;
    assert.equal(lines.length, 3);
    assert.ok(lines.every((line) => !line.includes(sentinel)));
    assert.match(lines.join("\n"), /fixture\.invalid/);
  } finally { console.warn = warn; console.error = error; }
});
