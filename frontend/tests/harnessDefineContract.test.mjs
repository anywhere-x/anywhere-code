import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = resolve(frontendRoot, "src");
const testsRoot = resolve(frontendRoot, "tests");

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function listSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSourceFiles(path));
    } else if (/\.(ts|tsx|vue|js|mjs)$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

/**
 * 被锁面的 tests/ 下非测试模块（.ts 但非 .test.ts；.d.ts 声明文件无
 * 运行时代码不锁）。run.mjs 的 define 替换面向 bundle 全体——被
 * .test.ts 直接/间接引用的 helper 与 src 同受「import.meta.url 被顶替
 * 为测试文件 URL」的静默错位影响。
 */
function listTestHelperModules(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTestHelperModules(path));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
      && !entry.name.endsWith(".d.ts")) {
      out.push(path);
    }
  }
  return out;
}

/**
 * Harness define 语义静态锁：
 * tests/run.mjs 的 `define: { "import.meta.url": testFile.url }` 是
 * **全局**替换——bundle 内任意被引模块的 import.meta.url 都会被顶替为
 * 入口测试文件的 URL（静默路径错位，无测试红）。当前形态安全的前提是
 * `frontend/src` 全域零 import.meta.url；本测试把该前提锁死：src
 * 内出现即红。若某模块确需资源基准 URL，必须显式注入（调用方传入
 * URL/路径参数），不得依赖被 harness 全局顶替的 import.meta.url。
 *
 * 锁面扩展：define 是 bundle 全局替换，而原锁
 * 只扫 src——tests/ 下被 bundle 进测试的非测试 helper
 * （如浏览器回放入口及未来新增 helper）引用
 * import.meta.url 时同样被静默顶替且不在锁面内。锁面扩到 tests/ 的
 * 非 .test.ts 模块（.test.ts 入口自身被顶替为自身 URL，语义等价不锁）。
 *
 * 残面声明：本锁的前提是
 * 「src 全域 + tests/ 非测试模块零 import.meta.url 即安全」，但 define
 * 是 **bundle 全局**替换——被 .test.ts 直接/间接引入的 node_modules
 * 依赖若读取 import.meta.url，同样被静默顶替为测试文件 URL，而第三方
 * 代码不在任何静态锁面内（全量扫描 node_modules 既不可行也全是未入
 * bundle 的假阳）。当前零违例（现依赖无该形态）。升级路径：引入新依赖
 *（尤其 ESM 环境探测/polyfill 族）时须确认其发布产物是否读
 * import.meta.url；确需引入时，改显式注入（调用方传 URL/路径参数）或
 * 为该依赖在 run.mjs 改用注入式 define 白名单（按模块路径限定替换面）。
 */
const offenders = [];
for (const file of listSourceFiles(srcRoot)) {
  const text = readFileSync(file, "utf8");
  if (text.includes("import.meta.url")) {
    offenders.push(file);
  }
}
for (const file of listTestHelperModules(testsRoot)) {
  const text = readFileSync(file, "utf8");
  if (text.includes("import.meta.url")) {
    offenders.push(file);
  }
}
assert(
  offenders.length === 0,
  `app/frontend/src 与 tests/ 非测试模块禁止引用 import.meta.url` +
    `（tests/run.mjs 的 define 是全局替换，会被静默顶替为测试文件 URL）: ${offenders.join(", ")}`,
);

/**
 * tests/*.test.mjs 挂链完备性锁：
 * run.mjs 自动发现的只是 .test.ts（readdir + endsWith）；.test.mjs 家族
 * 靠 package.json 的 test script 手工串联——新增 .test.mjs 忘挂链时将
 * 静默不跑且门禁无红（「测试从未运行表现为全过」
 * 假绿形态的姊妹面）。本锁双向对拍：磁盘上的每个顶层 .test.mjs 必须
 * 在 test script 中挂链；script 引用的每个 .test.mjs 必须真实存在
 * （防改链时留下死引用）。豁免无——新增 .test.mjs 的唯一正道是直接
 * 挂进 package.json test script。
 */
const mjsTestFiles = readdirSync(testsRoot, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
  .map((entry) => entry.name);
const packageJson = JSON.parse(
  readFileSync(join(frontendRoot, "package.json"), "utf8"),
);
const testScript = String(packageJson.scripts?.test ?? "");
// 精确匹配：挂链判定与死链方向共用 ``tests/<name>`` 引用形态的抽取集
// ——用 ``includes`` 子串匹配时，
// 互为子串的文件名（如 Update.test.mjs vs streamUpdate.test.mjs）会把
// 未挂链新文件误判为已挂链（假绿）。
const scriptChained = new Set(
  [...testScript.matchAll(/tests\/([\w.-]+\.test\.mjs)/g)].map((match) => match[1]),
);
const unchained = mjsTestFiles.filter((name) => !scriptChained.has(name));
assert(
  unchained.length === 0,
  `app/frontend/tests 下的 .test.mjs 未挂进 package.json test script` +
    `（不会被执行——假绿形态）: ${unchained.join(", ")}`,
);
const scriptReferenced = [...scriptChained];
const deadReferences = scriptReferenced.filter(
  (name) => !mjsTestFiles.includes(name),
);
assert(
  deadReferences.length === 0,
  `package.json test script 引用了不存在的 .test.mjs（死链）: ` +
    `${deadReferences.join(", ")}`,
);
