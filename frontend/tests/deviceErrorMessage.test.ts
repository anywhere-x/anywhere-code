import assert from "node:assert/strict";
import test from "node:test";
import { toShellView, toFileView, toToolCallView } from "../src/view/contentAdapter.ts";
import { deviceErrorMessage, sshDeviceErrorMessage } from "../src/utils/deviceErrorMessage.ts";
import { localePreference, setLocale, t } from "../src/composables/useLocale.ts";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";

test("device error copy comes from the declared code across every tool card", () => {
  const node: TimelineNode = { key: "tool:1", kind: "toolCall", rev: 1, name: "Bash", status: "failed",
    arguments: { path: "a.txt" }, result: "opaque transport text", error: { code: "DEVICE_UNREACHABLE", detail: "safe detail" } };
  assert.equal(toShellView(node).output, t("device.error.unreachable"));
  assert.equal(toToolCallView(node).result, t("device.error.unreachable"));
  const file = toFileView(node);
  assert.ok(JSON.stringify(file).includes(t("device.error.unreachable")));
  assert.equal(toToolCallView({ ...node, error: undefined, result: "DEVICE_UNREACHABLE: ordinary command output" }).result,
    "DEVICE_UNREACHABLE: ordinary command output");
});

test("terminal error identity has actionable unavailable-log wording", () => {
  assert.equal(deviceErrorMessage({ code: "PROCESS_LOG_UNAVAILABLE" }, "raw error"), t("device.error.processLogUnavailable"));
  assert.equal(deviceErrorMessage({ code: "DEVICE_UNREACHABLE" }, "raw error"), t("device.error.unreachable"));
  assert.equal(deviceErrorMessage({ code: "DEVICE_NOT_FOUND" }, "raw error"), t("device.error.identityUnavailable"));
  assert.notEqual(deviceErrorMessage({ code: "DEVICE_NOT_FOUND" }, "raw error"), t("device.error.unreachable"));
  assert.equal(deviceErrorMessage({ code: "OTHER" }, "ordinary error"), "ordinary error");
});

const sshErrors = [
  ["SSH_DEVICE_CONNECT_FAILED", /SSH 连接中断或未能建立.*SSH 服务在运行.*重新检查主机/, /SSH connection dropped or could not be established.*SSH is running.*check the host again/],
  ["SSH_DEVICE_HANDSHAKE_FAILED", /SSH 握手未完成.*直连 SSH 服务.*协议是否兼容/, /handshake did not complete.*directly to an SSH service.*protocol is compatible/],
  ["SSH_DEVICE_REMOTE_EXEC_FAILED", /已通过 SSH 登录.*无法执行远端命令.*账户是否有权/, /SSH login succeeded.*remote commands could not be run.*account is allowed/],
  ["SSH_DEVICE_REMOTE_ROOT_INVALID", /远端数据根目录不存在、不可访问或不允许使用.*检查配置的路径/, /remote data root does not exist, is inaccessible, or is not allowed.*configured path/],
  ["SSH_DEVICE_RUNTIME_START_FAILED", /已通过 SSH 登录.*Runtime 未启动.*检查远端运行环境/, /SSH login succeeded.*Runtime did not start.*remote environment/],
  ["SSH_DEVICE_FORWARD_FAILED", /无法建立 SSH 转发.*检查服务器的 SSH 转发设置/, /Could not establish SSH forwarding.*server's SSH forwarding settings/],
] as const;

for (const language of ["zh-CN", "en"] as const) {
  test(`SSH error codes give specific guidance in ${language}`, () => {
    const previousLocale = localePreference.value;
    setLocale(language);
    try {
      for (const [code, chinese, english] of sshErrors) {
        const message = sshDeviceErrorMessage(code);
        assert.match(message, language === "zh-CN" ? chinese : english, code);
        assert.equal(deviceErrorMessage({ code }, "opaque transport text"), message);
        if (code === "SSH_DEVICE_CONNECT_FAILED" || code === "SSH_DEVICE_HANDSHAKE_FAILED") {
          assert.doesNotMatch(message, /网络|\bnetwork\b/i, code);
        }
      }
    } finally {
      setLocale(previousLocale);
    }
  });
}
