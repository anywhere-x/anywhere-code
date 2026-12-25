# browser-env：浏览器回归的固定环境

[English](README.md) | 中文

前端浏览器回归（`frontend/tests/*.browser.mjs`）需要一个「playwright 包 + 本机 Chromium 缓存」都匹配的环境。本目录把替代组合固化进仓库，任何人生成同样环境，不再逐机试探。

<a id="selection-order"></a>

## 选择顺序

1. **声明组合**：`frontend` 自己的 playwright（仓库 `npm install` 装出的版本，当前 1.56.1 → Chromium 1194）。本机缓存里有 1194 时**必须**用它。
2. **固定替代组合（本目录）**：playwright 1.61.0 → Chromium 1228。适合缓存里只有 1228 的机器。Chromium 本体不下载、不提交，永远来自机器的 ms-playwright 缓存。

<a id="usage"></a>

## 用法

```sh
cd browser-env && npm install          # 只装 npm 包，不下载浏览器
export PLAYWRIGHT_MODULE="$(node browser-env/resolve-browser-env.mjs)"
node -e 'const {chromium}=require(process.env.PLAYWRIGHT_MODULE);(async()=>{const b=await chromium.launch({headless:true});console.log("ok",b.version());await b.close()})()'
```

解析脚本按上面的顺序自动挑第一个可用组合并打印路径；都不行时给出建立步骤并以非零码退出。**测试运行永远不下载浏览器**；缓存缺少声明版本时，允许用声明版本的 `playwright/cli.js install chromium` 一次性预装（见根 `AGENTS.md`）。

<a id="changing-the-version"></a>

## 换版本

改 `package.json` 里的 `playwright` 版本与 `//pinned.chromiumRevision`，同步更新根 `AGENTS.md` 与 `docs/reference/verification.zh.md` 的组合描述，然后在目标机器验证一次启动。
