# 产品仓库规范

适用于整个 Anywhere 产品仓库；目录内的 `AGENTS.md` 补充局部约束。引擎属于同级 `anywhere-harness` 仓库，分别遵守各自规范。

## 产品身份与数据根

- 显示品牌为 `Anywhere`，机器标识为 `anywhere-code`，产品包为 `anywhere-code-{backend,frontend,desktop}`。引擎依赖包名使用 `@anywhere-x/*`，按各包锁文件里的 registry 版本安装，不从同级 `../anywhere-harness` 链接。
- 开发启动（含 `start.sh`、源码后端与未打包 Electron）的默认数据根为当前用户主目录下的 `~/.anywhere-code-dev`，不依赖启动 cwd；打包 App 默认使用当前用户的 `~/.anywhere-code` 并显式传给后端；后端无显式根时始终使用 `~/.anywhere-code-dev`，`NODE_ENV` 不决定 profile。产品数据库、内嵌引擎、设备、保险箱、日志和桌面存储均位于所选根下。独立引擎的 `~/.anywhere` 不作为产品根。
- `ANYWHERE_PRODUCT_DATA_ROOT` 可显式选择隔离 profile。部署环境变量统一使用 `ANYWHERE_*`。测试只使用临时目录或虚拟 home。YAML 的相对 `data_root` / `devices.local_data_root` 从仓库根解析，目录由应用创建。原生应用使用 Anywhere 身份和上述 profile 布局。

## Rust 引擎接入和设备边界

- Anywhere 是使用 Node 和 Electron 的本地客户端。以引擎提交 `3cf781d2` 和产品提交 `33d2294c` 为行为基线，使用实际安装包与多节点引擎部署验收本机启动、云端连接、会话工作流、恢复和退出。引擎约束以同级 `anywhere-harness/AGENTS.md` 的 Rust 引擎重构规则为准。
- 产品自行管理模型、智能体、工具、技能定义及自有数据库与资源库。工作文件由目标 Device 与路径定位。产品经 SDK 的 `Device` 浏览、搜索、读写、上传下载和搬运工作文件，发现与安装外部技能，执行工作目录里的命令。SDK 负责本机私有 IPC、HTTP 直连和绑定引擎转发的 WS。
- 上传时由产品声明覆盖或仅新建意图。Device 的普通覆盖以最后一次成功发布为准，仅新建遇到同名文件时返回冲突并保留原文件。已发出但缺回执的副作用保持结果未知，显式新请求可以重新执行。历史、补档和实时界面消费 Rust 引擎声明的公开字段，大字段详情单独授权。

## 验证入口

- 测试的通用规则在 [docs/testing.zh.md](docs/testing.zh.md)：零个用例不算通过、证据文件怎么读、运行期间输入不变、别人的改动不动、什么可以提交、报告必须写什么、怎么修缺陷。它与引擎仓库各带一份逐字节相同的拷贝（附录除外），由 `npm run check:shared-doc` 守住，提交钩子在 `docs/testing.md` 被暂存时自动运行；附录 B 是本仓库的入口和文件目录。下面只写本仓库特有的规矩。
- 测试前先读 [验证说明](docs/reference/verification.md)，按其中现成入口执行；不要重新探索、临时拼装 Python 环境或修改测试代码适配本机路径。
- Rust 引擎验收先在同级引擎运行 `npm run test:env` 和引擎测试。需要实际引擎的后端和桌面验收使用本轮构建、与 SDK 匹配的 Rust 产物及隔离的数据根。导入时的 Python 验证入口只作行为对照。
- 产品浏览器测试用 `@playwright/test` 运行：`npm --prefix frontend run test:browser` 跑全部，单个套件用 `npm --prefix frontend run test:browser -- tests/<name>.spec.mjs`。不要写成 `npx --prefix frontend playwright test …`：`npx --prefix` 只改找包的位置、不改工作目录，加载不到 `frontend/playwright.config.ts`，测试会因没有 `baseURL` 和源码服务器而全部失败，输出还会落到仓库根目录未忽略的 `test-results/`。Playwright 与 `@playwright/test` 是 `frontend` 的 devDependency，`npm ci` 即有，不读 `PLAYWRIGHT_MODULE`；浏览器二进制首次用 `npx --prefix frontend playwright install chromium` 安装，测试运行本身不得自动下载浏览器。runner 自己起隔离的源码服务器（`frontend/tests/browserSourceServer.mjs`，固定端口 19002），不需要外部 dev 服务器，不读 `CHAT_TEST_URL`，不连接 9001／9002。保留的浏览器测试都是行为测试，不锁 DOM 层级、CSS 类名或实现细节；不借引擎旧版本、不改 `chromium.launch()`。
- 浏览器回归不访问真实会话、profile、保险箱与数据库；不能运行会停止既有服务的 `start.sh`，不能终止用户开发进程。
- 引擎 `npm test` 会删除并重建共享 SDK `dist`。先完成引擎构建/验证，再运行产品构建及依赖 SDK 的测试；两者不得并行。产品最终验证期间也不修改源码或夹具，不让多轮构建互相覆盖产物。

## 验证范围与完成标准

- 日常改动先运行影响范围内测试；用户要求“产品全绿”或整仓交付时，默认完整执行后端、前端、桌面 Node 测试/构建、前后端 lint。验证以计算逻辑、状态机和协议为主，不新增 Playwright 依赖作为默认前置条件。
- 对话区域优先用纯函数/归约器测试覆盖事件合并、分组、稳定身份、流式转持久化、分页、审批、恢复及滚动目标计算。真实布局/动画/滚动几何/原生 Electron 隔离有相关改动时，再运行对应的现有浏览器回归；明确要求“所有现存测试入口”时才执行全部浏览器专项。报告时区分默认验证与额外运行时回归。
- `frontend` 的 `test:browser` 就是全部前端浏览器测试：`frontend/tests/*.spec.mjs` 每个文件是一个 Playwright 测试，不另有未登记的浏览器入口。新增浏览器测试即新增 `*.spec.mjs` 并同步文档；只导出检查函数的辅助文件必须由实际入口调用，空执行不算覆盖。
- 以真实退出码为准，不用 `command | tail` 掩盖失败。全绿要求本轮全部必需检查退出 0，无失败或未执行项；单文件复跑通过不能代替修复后的完整所属套件。lint 警告与构建提示如实说明，不能宣称零警告。
- 失败先区分环境、测试夹具和产品逻辑，修复根因。夹具使用当前协议与共享构造器，不为旧夹具放宽生产守卫；旧功能明确退役时，测试现行退役契约并记录原因，不复制退役实现到测试中自证。
- 禁止 skip、吞异常、删除仍有效的业务断言或任意增加超时来制造全绿；并发/租约测试应固定时间前提，动画测试按实际生命周期等待。测试不通过或环境缺失必须明确报告，不能先宣称完成再补证据。
- 提交推送前核对全部改动范围、`git diff --check`、最终测试证据和远端状态，保留用户原有改动；不擅自 `stash/reset/restore/clean`。结束时回收本轮启动的临时服务，并报告提交号和推送结果。
