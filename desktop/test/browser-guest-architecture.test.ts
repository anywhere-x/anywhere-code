import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const root = path.resolve(__dirname, "../..");

function source(relative: string): string {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

function productionFiles(directory: string): string[] {
  const absolute = path.join(root, directory);
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(directory, entry.name);
    if (entry.isDirectory()) return productionFiles(relative);
    return /\.(?:ts|vue)$/.test(entry.name) ? [relative] : [];
  });
}

describe("browser guest 架构自锁", () => {
  it("生产路径不存在旧 WebContentsView 双表面与人工输入链路", () => {
    const files = [
      ...productionFiles("src"),
      ...productionFiles("../frontend/src"),
    ];
    const forbidden = [
      /\bWebContentsView\b/,
      /\brenderMode\b/,
      /(?:anywhere|anywhere):browser:set-presentation/,
      /(?:anywhere|anywhere):browser:stream-ack/,
      /(?:anywhere|anywhere):browser:input-(?:mouse|key|text)/,
      /data-browser-overlay/,
      /\bbrowserOverlay\b/,
      /\bstartScreencast\b/,
      /\bstopScreencast\b/,
      /\backFrame\b/,
      /\bforward(?:Mouse|Key|Text)\b/,
      /\bCapture[\s_-]+(?:input\b|人工输入)/i,
    ];
    for (const file of files) {
      const text = source(file);
      for (const pattern of forbidden) {
        assert.doesNotMatch(text, pattern, `${file} 重新引入旧浏览器架构：${pattern}`);
      }
    }
  });

  it("唯一 owner 强制安全钩子与 generation 围栏", () => {
    const main = source("src/main.ts");
    const manager = source("src/browser/guest-manager.ts");
    const security = source("src/browser/webview-guest-security.ts");
    assert.match(main, /webviewTag:\s*true/);
    assert.match(main, /installWebviewGuestHooks\(mainWindow,\s*browserGuestManager\)/);
    assert.match(security, /will-attach-webview/);
    assert.match(security, /sandbox\s*=\s*true/);
    assert.match(security, /nodeIntegration\s*=\s*false/);
    assert.match(security, /contextIsolation\s*=\s*true/);
    assert.match(security, /webSecurity\s*=\s*true/);
    assert.match(manager, /requireIdentity/);
    assert.match(manager, /旧 generation 命令结果已丢弃/);
    assert.match(manager, /entry\.ops\?\.dispose\(\)/);
  });

  it("截图读 guest 页面位图，近透明 webview 不走会透出宿主的 CDP 截图", () => {
    const ops = source("src/browser/ops.ts");
    assert.match(ops, /wc\.capturePage\(\)/);
    assert.doesNotMatch(ops, /Page\.captureScreenshot/);
    assert.doesNotMatch(ops, /fromSurface/);
  });

  it("webview 在插入前声明 allowpopups，新窗口链接才能交给当前页", () => {
    const surface = source("../frontend/src/components/workspace/BrowserGuestSurface.vue");
    assert.match(surface, /<webview[\s\S]*?allowpopups=""/);
  });

  it("renderer 只在 dom-ready 后读取 guestInstanceId", () => {
    const surface = source("../frontend/src/components/workspace/BrowserGuestSurface.vue");
    assert.match(surface, /const attachWhenDomReady[\s\S]*?getWebContentsId\(\)/);
    assert.match(surface, /on\("dom-ready", attachWhenDomReady/);
    assert.doesNotMatch(surface, /on\("did-attach"[\s\S]*?getWebContentsId\(\)/);
    assert.match(surface, /if \(!attachedReady\.value \|\| !attachedElement\) return false/);
  });
});
