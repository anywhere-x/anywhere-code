# 桌面 KV 存储契约

[English](desktop-storage.md) | 中文

桌面主题、草稿和打开文件历史共用当前 profile 的 `web-storage.sqlite`。开发启动（`start.sh`、源码后端和未打包 Electron）的默认根为当前用户主目录下的 `~/.anywhere-code-dev`；打包 App 默认根为当前用户的 `~/.anywhere-code`。两种 profile 使用相同布局：`product.db` 位于根目录，内嵌引擎位于 `engine/`，本机设备位于 `devices/local/`，桌面 KV、保险箱与日志也保存在所选根下。`ANYWHERE_PRODUCT_DATA_ROOT` 可选择隔离 profile，桌面始终把所选根显式传给后端；目录由应用创建。YAML 的相对数据路径从仓库根解析，不随 npm 的 backend cwd 改变。开发不隐式读取 App profile，也不自动迁移旧数据。独立引擎保持原有 cwd 下 `engine.db` 默认行为；`globalHome` 保留用户 home 供第三方资源发现，不是产品存储根。

数据库通过 Electron 内置 `node:sqlite` 打开，不引入新的 native 模块。`kv` 使用文本主键和文本值，`metadata` 保存一次性导入状态；两表均使用 `WITHOUT ROWID`。常规启动只读取导入标记和所需键，单键读取使用主键查询，单键写入/删除不会序列化、扫描或复制其他会话的历史。

主进程持有同一个 storage owner，提供同步 IPC，并把 owner 传给过渡页读取主题。主题默认 light，显式 system 才查询系统主题。过渡页没有 JSON fallback。

<a id="import-and-recovery"></a>

## 导入与恢复

唯一导入来源是当前 profile 的原 canonical `web-storage.json`；不检查兄弟 profile、旧 namespace 或其他文件名。首次打开时在 `BEGIN IMMEDIATE` 中再次检查 `json-import-v1` 标记，读取并验证整个旧 JSON，逐键 `INSERT OR IGNORE` 后与完成标记一并提交。数据库已有的新值优先。空对象和旧实现曾允许的空文件作为显式空存储处理，非对象、非字符串值和损坏 JSON 明确报错。

旧 JSON 的字节和文件原样保留。完成标记一旦提交，后续启动和 IPC 不再读取、解析或 stat 该旧文件；用户在 SQLite 中删除的值不会被旧 JSON 复活。原文件之后被修改也不会再次导入。无旧文件的新 profile 同样提交完成标记，避免将来意外导入迟到的旧数据。

导入数据和完成标记在同一事务中，锁竞争、读取失败、JSON 验证失败或进程中断时可以重试。两个实例串行获得写锁，并在锁内复查标记，不会重复覆盖。失败明确向启动路径抛出，不把错误解释成空草稿。

<a id="persistence-and-errors"></a>

## 持久化与错误

数据库采用 `journal_mode=DELETE` 和 `synchronous=FULL`。每次 set/remove 只有在 SQLite 事务 COMMIT 成功后才返回 `{status:"persisted"}`；即使待写值与原值相同也必须获得真实持久化回执。失败回滚并返回 `WRITE_FAILED`，没有能掩盖磁盘失败的内存缓存。多个 owner 直接读取已提交数据。

读取失败不会变成 null。同步 IPC 始终设置响应，成功发送 `{status:"read",value:string|null}`，失败发送 `{status:"failed",code:"READ_FAILED"}`。preload 的 `storageRead` 将纯对象回执传到前端，避免依赖 Electron 对 Error 自定义属性的传递；原 `storageGet` 成功仍返回 string/null，失败抛固定错误。前端使用 `storageRead` 失败回执阻止浏览器存储降级和后续 read-merge-write。错误通道不携带键、值、文件路径或底层异常正文。

当前 profile 目录权限为 0700，canonical 数据库为 0600。初始化拒绝 profile 目录自身的符号链接，以及数据库、导入文件、SQLite journal/WAL/SHM 名称上的符号链接、非普通文件和硬链接，不通过这些入口访问其他 profile。正常系统父目录仍由操作系统解析。不支持在运行中由其他进程替换数据库/目录，或在同一 profile 中混跑仍写 JSON 的旧产品版本。

<a id="verification"></a>

## 验证

`web-storage.test.ts` 和 `branding.test.ts` 由 `npm --prefix desktop test` 自动收集。定向检查可运行：

```sh
desktop/node_modules/.bin/tsc -p desktop/tsconfig.test.json
node --test desktop/dist-test/test/web-storage.test.js desktop/dist-test/test/branding.test.js
```

覆盖一次性导入、原文件保留、不再读取旧 JSON、显式删除、失败回滚、损坏/只读数据库、进程中断、多实例导入、权限与 links 边界。20,000 个键的夹具断言实际查询计划是主键 SEARCH，没有全表 SCAN，并在禁止读取旧 JSON 的情况下执行多次定点读写。

`desktop/test/run-storage-edit.cjs` 通过两个真实 Electron 进程和临时 profile，覆盖 preload/IPC 的持久化回执、SQLite BEGIN 锁/COMMIT 锁/约束失败、失败不触发 rollback、图像写入 ENOSPC、账户边界与重启恢复。它沿用已有产品入口 `npm --prefix desktop run test:app`，也可在桌面构建完成后直接执行。所有夹具使用合成临时数据，不操作真实 profile。
