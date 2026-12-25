import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WebPreferences } from "electron";
import {
  hardenWebviewPreferences,
  validateWebviewAttach,
  type WebviewAttachParams,
  type WebviewGuestIntentIdentity,
} from "../src/browser/webview-guest-security";

const intent: WebviewGuestIntentIdentity = {
  sessionId: "s1",
  generation: 3,
  partition: "anywhere-browser-s1-3-random",
};

describe("webview guest will-attach 安全闸门", () => {
  it("没有预登记 intent、错误初始 URL、错误 partition 均 fail-closed", () => {
    assert.equal(
      validateWebviewAttach({ src: "about:blank", partition: intent.partition }, null).allowed,
      false,
    );
    assert.equal(
      validateWebviewAttach({ src: "https://evil.test", partition: intent.partition }, intent).allowed,
      false,
    );
    assert.equal(
      validateWebviewAttach({ src: "about:blank", partition: "persist:shared" }, intent).allowed,
      false,
    );
    assert.equal(
      validateWebviewAttach({ src: "about:blank", partition: intent.partition }, intent).allowed,
      true,
    );
  });

  it("拒绝持久 partition，即使它来自 Main intent", () => {
    const unsafe = { ...intent, partition: "persist:browser" };
    assert.equal(
      validateWebviewAttach({ src: "about:blank", partition: unsafe.partition }, unsafe).allowed,
      false,
    );
  });

  it("覆盖危险 WebPreferences 并移除 renderer 注入参数", () => {
    const preferences = {
      sandbox: false,
      contextIsolation: false,
      webSecurity: false,
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      webviewTag: true,
      preload: "/tmp/evil.js",
    } as WebPreferences;
    const params: WebviewAttachParams = {
      src: "about:blank",
      partition: intent.partition,
      preload: "/tmp/evil.js",
      nodeintegration: "true",
      nodeintegrationinsubframes: "true",
      disablewebsecurity: "true",
      allowpopups: "true",
      webpreferences: "sandbox=no, webSecurity=no",
    };

    hardenWebviewPreferences(preferences, params, intent);

    assert.deepEqual(
      {
        sandbox: preferences.sandbox,
        contextIsolation: preferences.contextIsolation,
        webSecurity: preferences.webSecurity,
        nodeIntegration: preferences.nodeIntegration,
        nodeIntegrationInSubFrames: preferences.nodeIntegrationInSubFrames,
        webviewTag: preferences.webviewTag,
        preload: preferences.preload,
      },
      {
        sandbox: true,
        contextIsolation: true,
        webSecurity: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        preload: undefined,
      },
    );
    assert.equal(params.allowpopups, "true");
    assert.equal(params.src, "about:blank");
    assert.equal(params.partition, intent.partition);
    assert.equal(params.preload, undefined);
    assert.equal(params.nodeintegration, undefined);
    assert.equal(params.nodeintegrationinsubframes, undefined);
    assert.equal(params.disablewebsecurity, undefined);
    assert.equal(params.webpreferences, undefined);
  });
});
