import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildChildEnv,
  isAllowedEnvKey,
  pickAllowedEnv,
} from "../src/env-filter";

/**子进程环境白名单：键集合、优先级合并、PATH 并集、丢弃计数。 */
describe("isAllowedEnvKey", () => {
  it("允许基础键与代理变量的大小写两种形态", () => {
    for (const key of [
      "PATH",
      "HOME",
      "TMPDIR",
      "LANG",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "http_proxy",
      "https_proxy",
      "no_proxy",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
    ]) {
      assert.equal(isAllowedEnvKey(key), true, key);
    }
  });

  it("允许 LC_* 前缀（locale 族）", () => {
    assert.equal(isAllowedEnvKey("LC_ALL"), true);
    assert.equal(isAllowedEnvKey("LC_CTYPE"), true);
    assert.equal(isAllowedEnvKey("LC_MESSAGES"), true);
  });

  it("拒绝 shell profile 自定义变量与敏感键", () => {
    for (const key of [
      "SECRET_TOKEN",
      "ANTHROPIC_API_KEY",
      "npm_config_registry",
      "ZSH",
      "TERM_PROGRAM",
      "ANYWHERE_MASTER_KEY", // 宿主按需显式注入，不从 shell/process 继承
      "CONDA_PREFIX",
      "USER",
      "XPC_FLAGS",
    ]) {
      assert.equal(isAllowedEnvKey(key), false, key);
    }
  });
});

describe("pickAllowedEnv", () => {
  it("只保留白名单键，跳过 undefined 值", () => {
    const picked = pickAllowedEnv({
      PATH: "/usr/bin",
      SECRET: "leak",
      MISSING: undefined,
      LC_ALL: "en_US.UTF-8",
    });
    assert.deepEqual(picked, { PATH: "/usr/bin", LC_ALL: "en_US.UTF-8" });
  });
});

describe("buildChildEnv", () => {
  it("进程自身 env 优先于 shell 抽取值，extra 覆盖一切", () => {
    const { env } = buildChildEnv(
      { HOME: "/shell/home", LANG: "en_US.UTF-8", PATH: "/shell/bin" },
      { HOME: "/proc/home", SECRET: "x" },
      { ANYWHERE_MASTER_KEY: "host-generated-key", ANYWHERE_DESKTOP_BROWSER_BRIDGE: "http://127.0.0.1:9003" },
    );
    assert.equal(env.HOME, "/proc/home");
    assert.equal(env.LANG, "en_US.UTF-8"); // shell 兜底键保留
    assert.equal(env.ANYWHERE_MASTER_KEY, "host-generated-key"); // 显式注入
    assert.equal(env.ANYWHERE_DESKTOP_BROWSER_BRIDGE, "http://127.0.0.1:9003");
    assert.equal("SECRET" in env, false);
  });

  it("PATH 并集：进程自身条目在前、去重、无空段", () => {
    const { env } = buildChildEnv(
      { PATH: "/shell/bin:/shared" },
      { PATH: "/proc/bin:/shared" },
      {},
    );
    assert.equal(env.PATH, "/proc/bin:/shared:/shell/bin");
  });

  it("两端都没有 PATH 时不注入空 PATH", () => {
    const { env } = buildChildEnv({ HOME: "/h" }, { HOME: "/h" }, {});
    assert.equal("PATH" in env, false);
  });

  it("支持自定义路径分隔符（Windows ;）", () => {
    const { env } = buildChildEnv({ PATH: "C:\\shell" }, { PATH: "C:\\proc" }, {}, {
      pathDelimiter: ";",
    });
    assert.equal(env.PATH, "C:\\proc;C:\\shell");
  });

  it("统计两端被丢弃的键数（undefined 不计入进程端丢弃）", () => {
    const { droppedShellKeys, droppedProcKeys } = buildChildEnv(
      { SECRET_SHELL: "1", PATH: "/s", JUNK: "2" },
      { SECRET_PROC: "1", UNSET: undefined, HOME: "/h" },
      {},
    );
    assert.equal(droppedShellKeys, 2);
    assert.equal(droppedProcKeys, 1); // UNSET 未设置，不算丢弃
  });
});

it("Windows preserves essential OS fields case-insensitively without forwarding loader hooks", () => {
  const descriptor=Object.getOwnPropertyDescriptor(process,"platform")!;
  try {
    Object.defineProperty(process,"platform",{value:"win32"});
    const {env}=buildChildEnv(
      {Path:"C:\\shell",SystemRoot:"C:\\shell-root",PSModulePath:"untrusted modules"},
      {Path:"C:\\host",SystemRoot:"C:\\Windows",Temp:"C:\\temp",UserProfile:"C:\\users\\fixture",COR_ENABLE_PROFILING:"1"},
      {},{pathDelimiter:";"});
    assert.equal(env.PATH,"C:\\host;C:\\shell");
    assert.equal(env.SYSTEMROOT,"C:\\Windows");
    assert.equal(env.TEMP,"C:\\temp");
    assert.equal(env.USERPROFILE,"C:\\users\\fixture");
    assert.equal(Object.keys(env).some(key=>["PSMODULEPATH","COR_ENABLE_PROFILING"].includes(key.toUpperCase())),false);
  } finally {Object.defineProperty(process,"platform",descriptor);}
});
