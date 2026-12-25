/**vitest 全局 setup（每个测试文件各执行一次，patch 幂等）。
 *
 * 背景（vitest 4.1.10 / Node 24 / macOS）：
 * supertest 对 express app 走 `app.listen(0)`（无 host，绑定双栈 [::]），
 * superagent 拨号 127.0.0.1（IPv4）。macOS 临时端口区间 49152-65535 内
 * 若有外部进程以 IPv4 专用监听占住某端口（实测 IntelliJ IDEA 内置服务
 * 127.0.0.1:63342，lsof 确认 IPv4），OS 的 IPv6 族端口分配器不感知该
 * 占用，可能把同一端口号发给我们的 [::] 监听；随后 IPv4 拨号被 OS 路由
 * 到更具体的 IPv4 专用监听（外部进程）——请求打到别人家服务器，产生
 * 随机位置的 301/404/405/ECONNRESET/挂起（全量套件 ~7% 复现，单文件
 * 低量难命中；与 mock/worker 无关——最小复现已证伪 mock/全局/env
 * 跨文件泄漏）。
 *
 * 做法：把 supertest 生成的请求 URL 主机从 127.0.0.1 改为 [::1]。
 * 服务端仍绑定 [::]（保持 supertest 依赖的同步 bind 语义），客户端
 * 改为 IPv6 回环拨号——族别一致，IPv4 专用监听的外部进程不可能截获；
 * OS 的 IPv6 分配器也不会把 IPv6 族内已占端口发给我们的 [::] 监听。
 * 仅影响测试进程内 supertest 请求，不触碰生产代码。
 */
import supertest from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll } from "vitest";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-product-unit-"));
const isolatedVariables = ["ANYWHERE_PRODUCT_CONFIG", "ANYWHERE_PRODUCT_DATA_ROOT", "ANYWHERE_GLOBAL_HOME"] as const;
const previousEnvironment = Object.fromEntries(isolatedVariables.map((key) => [key, process.env[key]]));
const configPath = path.join(testRoot, "product.yaml");
fs.writeFileSync(configPath, JSON.stringify({ auth: { default_user_id: "local-user" }, data_root: path.join(testRoot, "profile"), devices: {
  default_device_id: "local", resource_source_device_id: "local", instances: [{
    device_id: "local", name: "Test Local", type: "local", config: { root_path: path.join(testRoot, "device") },
  }],
} }));
process.env.ANYWHERE_PRODUCT_CONFIG = configPath;
process.env.ANYWHERE_PRODUCT_DATA_ROOT = path.join(testRoot, "profile");
process.env.ANYWHERE_GLOBAL_HOME = path.join(testRoot, "home");
fs.mkdirSync(process.env.ANYWHERE_GLOBAL_HOME, { recursive: true });
afterAll(() => {
  for (const key of isolatedVariables) {
    const previous = previousEnvironment[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

type ServerAddress = (app: unknown, path: string) => string;

const TestCtor = (
  supertest as unknown as { Test: { prototype: { serverAddress: ServerAddress } } }
).Test;

const origServerAddress = TestCtor.prototype.serverAddress;

if (!(origServerAddress as unknown as { __anywhereV6Loopback?: boolean }).__anywhereV6Loopback) {
  const patched = function (this: unknown, app: unknown, path: string): string {
    const url = origServerAddress.call(this, app, path);
    return url.replace("http://127.0.0.1:", "http://[::1]:");
  } as ServerAddress;
  (patched as unknown as { __anywhereV6Loopback: boolean }).__anywhereV6Loopback = true;
  TestCtor.prototype.serverAddress = patched;
}
