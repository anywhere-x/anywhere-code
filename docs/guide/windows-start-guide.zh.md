# Windows 启动指南

[English](windows-start-guide.md) | 中文

本指南适用于 Windows x64 上的源码开发。`start.ps1` 以 Web 形态启动产品（后端和前端开发服务器，本机引擎由后端自己启动），或用 `-App` 启动 Electron 桌面程序——它自行分配本机端口，启动同一个后端，再打开前端页面。

<a id="preparation"></a>

## 准备

使用 PowerShell 5.1 或更新版本、Node.js x64 22.13 及以上的 22.x 版本或 24 及以上版本，以及 npm。检出 `anywhere-code`。引擎与设备程序来自 `npm ci` 装入的 `@anywhere-x` 平台包；SDK 同样按 `@anywhere-x` 包安装，版本和完整性由各包的锁文件固定。不需要 Rust 工具链，也不需要同级仓库：只有自己构建平台包时才需要 Rust 工具链，做法见引擎仓的贡献指南。

```powershell
npm.cmd ci
```

<a id="build"></a>

## 构建

在 `anywhere-code` 仓库根目录安装各包的锁定依赖，并准备 Windows Electron 程序。

将 `markdown-renderer` 也检出到同一父目录。从产品仓库根目录运行以下命令。公共 npm 源无法提供锁定的 `@anywhere-x` 包时，先构建同级源码，再用 `cache:packages` 校验包名、版本和完整性并写入 npm 缓存。它不发布包，也不修改锁文件。

```powershell
npm.cmd --prefix ../markdown-renderer ci
npm.cmd --prefix ../markdown-renderer run build
npm.cmd run cache:packages
npm.cmd --prefix backend ci --ignore-scripts
npm.cmd --prefix backend rebuild esbuild
npm.cmd --prefix frontend ci
npm.cmd --prefix desktop ci
npm.cmd --prefix desktop run install:electron
```

Windows 开发环境建议同时构建原生权限助手：

```powershell
node shared/local-engine-identity/build-windows-private.mjs
```

默认使用 `cl.exe`，也可用 `CC` 指定兼容的 C 编译器。未生成助手时，开发版读取引擎凭据会调用 PowerShell 校验文件权限，这会增加每次发送和历史读取的耗时。生成助手后重启桌面开发版以加载它；两种实现都会检查文件权限。

这里使用 `better-sqlite3` npm 包随附的 Windows x64 SQLite 模块。安装后单独执行 `rebuild esbuild`，完成后端开发工具的安装步骤。直接对后端运行 `npm ci` 时，npm 还会调用 `node-gyp` 检查 Visual Studio C++ Build Tools 和 Windows SDK。

依赖就绪后，构建前端、后端和桌面入口。浏览器手册检查要求生成文件使用 LF 换行，Windows 检出后先运行生成脚本。

```powershell
npm.cmd --prefix backend run build
npm.cmd --prefix frontend run build
node desktop/scripts/sync-browser-manual.cjs --write
npm.cmd --prefix desktop run build
```

<a id="start"></a>

## 启动

在仓库根目录打开 PowerShell，用 `Get-ExecutionPolicy` 查看当前生效的脚本执行策略，用 `Get-ExecutionPolicy -List` 查看策略来源。对于从可信 Git 仓库检出的脚本，如果当前策略是 `Restricted` 且组织允许执行本地脚本，可在当前 PowerShell 窗口运行以下命令。

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned
```

`Process` 只影响当前 PowerShell 会话和继承设置的子进程。配置了 `MachinePolicy` 或 `UserPolicy` 时，组织策略优先，按组织允许的方式运行脚本。更多说明见 [PowerShell 执行策略](https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-5.1)。

`start.ps1` 是 `start.sh` 在 Windows 上的写法，两者接受相同的选项。

```powershell
.\start.ps1
```

打开 `http://127.0.0.1:9002`。启动器先起后端，等它报告就绪后才起前端，Ctrl+C 一起结束。后端从 `backend\node_modules` 下已安装的 `@anywhere-x` 平台包里启动本机引擎和设备程序。

要启动已构建的桌面 App 而不是 Web 形态：

```powershell
.\start.ps1 -App
```

它需要上面「构建」一节的三个构建产物；缺哪个会报出产出它的命令。

要运行同级 `..\anywhere-harness` 当前构建的引擎和设备，加上 `-Engine`；`-Engine build` 先构建，`-Engine restore` 换回发布版且不启动。

开发数据默认放在当前用户主目录的 `~/.anywhere-code-dev`。可用 `-Data` 或 `ANYWHERE_PRODUCT_DATA_ROOT` 选择独立目录，`-Data` 优先。相对路径从产品仓库根目录解析。

```powershell
.\start.ps1 -Data .\anywhere-dev\windows-desktop
.\start.ps1 -App -Data .\anywhere-dev\windows-desktop
.\start.ps1 -Help
```

用 `-App` 时，启动完成后会看到 Anywhere 窗口。点右上角 × 会隐藏窗口，不结束正在运行的会话。点击系统托盘中的 Anywhere（可能在任务栏的隐藏图标区）或再次启动 Anywhere 可恢复窗口。选择托盘菜单或「文件」菜单中的「退出 Anywhere」才会停止服务。若系统托盘不可用，关闭窗口会退出，避免应用隐藏后无法恢复。

<a id="windows-command-sandbox"></a>

## Windows 命令沙箱

在「设置 → 设备」选择「配置沙箱账户」，按 Windows 提示完成管理员授权。配置完成后，桌面会实测命令和终端。每个 Windows 登录用户各自注册一个沙箱账户，默认应用数据也位于各自的用户目录。

Windows 的 `windows-acl-write` 是**部分写限制**，不隔离读取、凭据读取或网络，也不支持在可写根内再排除一个子目录。读写文件工具仍按各自的路径权限处理。未探测或探测失败时，设备报告 `none`；显式要求沙箱的命令不会退回无沙箱运行。

- 只授权命令实际需要写入的 NTFS 目录。使用 Windows PowerShell 5.1 时，命令如果需要临时写入，应把设备声明的 `directories.tmp`（权限里的 `{tmp}`）放入本次写允许清单，不要授权整个系统临时目录。空写根不会得到隐式临时写权。
- 授权根不能是卷根、共享根或目录联接。目录 ACL 和可继承的 Low 完整性标签可能在命令退出后保留，首次授权可能影响现有子目录；目录移动、现有权限和硬链接会影响实际边界。不要把该机制当成强隔离，也不要用真实业务目录做破坏性验收。
- Windows 的内置本机终端（桌面与 Web 形态一致）默认以当前账户运行 PowerShell：主机 scope 授予目标所在卷（卷根）并允许无沙箱执行时，命令和终端都可以无沙箱运行，与 POSIX 授予 `/` 的规则一致；scope 未覆盖的其他卷仍不在授权范围内。显式请求受限 PTY 时，Device 先验证沙箱，再按本次写根启动终端。后端就绪后会预热一个可复用的本机命令设备。项目资源和文件浏览使用独立的纯文件连接。
- 可以在 Windows 原生 Device 上运行 `anywhere-device.exe sandbox-notice` 查看沙箱实现的许可证说明。

<a id="troubleshooting-startup-problems"></a>

## 排查启动问题

| 现象 | 检查方式 |
| --- | --- |
| `running scripts is disabled on this system` | 按本指南的启动步骤核对 PowerShell 执行策略。 |
| `Node.js was not found on PATH` 或 `Unsupported Node.js version` | 安装准备章节列出的 Node.js 版本并重开 PowerShell，确认 `node --version`。 |
| `-App: missing build output` | 从产品仓库根目录执行本指南的构建命令，再启动。Web 形态不需要构建产物。 |
| `Browser manual is stale` | 运行 `node desktop/scripts/sync-browser-manual.cjs --write`，然后重新构建桌面入口。 |
| 找不到本机 Device | 核对同一轮构建的 `anywhere-device.exe` 是否位于引擎程序旁。 |
| Electron 安装时报 `TypeError: fetch failed` | 检查能否访问 Electron 下载源。也可在当前 PowerShell 会话将 `ELECTRON_MIRROR` 指向可信的 Electron 镜像，再运行 `npm.cmd --prefix desktop run install:electron`。安装器仍会校验锁定版本的压缩包。 |
| 窗口停在启动页或出现启动错误 | 查看所选数据目录下的 `logs/desktop.log`。日志会记录引擎、后端和页面加载各阶段。 |

<a id="glossary"></a>

## 术语表

- Electron 是 Anywhere 的桌面宿主，负责打开应用窗口和管理本机服务。
- SDK 是产品连接 Anywhere Engine 的开发包，版本和完整性由各产品包的锁文件固定。
