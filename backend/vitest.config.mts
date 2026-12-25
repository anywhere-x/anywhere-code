import { defineConfig } from "vitest/config";

const platformTests = [
  { file: "src/dev-launcher.test.ts", hosts: ["darwin", "linux"], reason: "start.sh and POSIX process groups" },
  { file: "src/routes/https-device-install.test.ts", hosts: ["darwin", "linux"], reason: "a real Runtime exports a native POSIX root for the Linux SSH installation receipt" },
];
const notApplicable = platformTests.filter(({ hosts }) => !hosts.includes(process.platform));
for (const { file, hosts, reason } of notApplicable) {
  console.info(`Not applicable on ${process.platform}: ${file} (requires ${hosts.join(" or ")}: ${reason})`);
}

// Explicitly select the Rust manual-management transport test against the real
// Ubuntu CLI (ssh-device-transport.rust-manual.ubuntu.integration.test.ts). It needs an authorised
// key-only Ubuntu host (AW_RUST_MANUAL_UBUNTU_HOST, a ~/.ssh/config alias) and the local x86_64
// Linux anywhere-device (AW_RUST_MANUAL_UBUNTU_DEVICE). Unselected, the file is EXCLUDED here at
// registration — the suite collects nothing from it and stays green; selected, it must collect and
// pass, and a missing or invalid device fails at setup (non-zero). Never a skip on a collected test.
const rustManualUbuntuFile = "src/services/ssh-device-transport.rust-manual.ubuntu.integration.test.ts";
const rustManualUbuntuSelected = Boolean(process.env.AW_RUST_MANUAL_UBUNTU_HOST?.trim() && process.env.AW_RUST_MANUAL_UBUNTU_DEVICE?.trim());
if (!rustManualUbuntuSelected) {
  console.info(`Not run: ${rustManualUbuntuFile} — set AW_RUST_MANUAL_UBUNTU_HOST and AW_RUST_MANUAL_UBUNTU_DEVICE to select it`);
}
const explicitIntegrationExclusions = rustManualUbuntuSelected ? [] : [rustManualUbuntuFile];

export default defineConfig({
  test: {
    // 单元测试与集成测试，排除需要真实引擎/模型的 e2e 集成测试。
    include: ["src/**/*.test.ts"],
    ...(notApplicable.length || explicitIntegrationExclusions.length
      ? { exclude: [...notApplicable.map(({ file }) => file), ...explicitIntegrationExclusions] } : {}),
    // 测试环境：node（不涉及 DOM）。
    environment: "node",
    // 启用全局 describe/test/expect，无需 import。
    globals: true,
    // 慢路由集成测试（supertest 起真实服务）默认 5s 在并行负载下间歇超时。
    testTimeout: 15_000,
    // supertest 请求走 [::1] 拨号（服务端仍 [::] 监听）：杜绝 macOS 临时端口
    // 区间内被外部进程（IDE 内置服务 63342 等）以 IPv4 专用监听占住的端口
    // 截获请求的跨族竞态——族别不钉死时全量套件约 7% 随机失败。
    setupFiles: ["./vitest.setup.ts"],
    pool: "threads",
    // 单 worker 是本套件的【择优形态】而非妥协（vitest 4.1.10）：
    // 1. 「vi.mock 注册表跨文件泄漏」旧假设已被最小复现证伪——同 worker 复用下
    //    （isolate:false 亦然）vitest 对每个测试文件重置 mock 注册表/模块图，
    //    并快照还原 globalThis 污染与 process.env 变更，A 文件的 vi.mock/
    //    全局污染对 B 文件完全不可见（3/3 轮复现）。
    // 2. 历史间歇失败（4 线程 ECONNRESET、2 线程 settings 脱敏 404/scanroot
    //    偶发）非 mock 泄漏亦非 worker 并行：根因是 supertest listen(0) 双栈
    //    绑定撞上外部进程占用的临时端口（见 vitest.setup.ts），单 worker 也
    //    复现（2~3/30~40 全量）；钉死 IPv4 后并行理论同样安全。
    // 3. 保持单 worker 的理由是性能而非规避：套件属 import/transform 瓶颈，
    //    多 worker 重复加载模块——负载下单 worker ~1.0s vs 4 worker ~1.7s
    //    （并行更慢）。若未来套件显著变重再重测权衡。
    maxWorkers: 1,
  },
});
