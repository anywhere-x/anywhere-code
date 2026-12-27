# SSH 设备

[English](ssh-devices.md) | 中文

新设备通过 HTTPS 或 WSS 访问。SSH 可用于在目标机安装 Device Runtime。本文也保留已保存的桌面 SSH 设备的使用说明。文件、命令和后台进程使用统一的设备协议。

<a id="saved-desktop-devices-and-the-local-engine"></a>

## 已保存的桌面设备与本地引擎

1. 编辑已保存的 SSH 设备时，可填写目标主机、SSH 端口和用户名。数据根默认是 `~/.anywhere-code/device-ws`，也可填写远端绝对路径或主目录下的其他子目录。`~` 按远端 SSH 登录账号的主目录展开。登录后，连接或安装会以该账号的权限创建缺失目录，不修改已有目录的权限。
2. 首次使用选「安装并测试」。Anywhere 在发送密码前检查主机身份，首次遇到这台主机时请确认信任；界面不会要求填写或展示指纹。确认安装后 App 才验证密码，上传打包时内置的 Linux x64 glibc Runtime。压缩包只含 Rust 的 `anywhere-device` 可执行文件及其清单，不在目标机执行 npm 安装。目标机须为 Linux x86_64、glibc 2.28 及以上，带 OpenSSL 和常用 Linux 工具：`sh`、coreutils、`tar`、`sha256sum`、`flock`、`setsid` 和 `getent`。
3. 之后手动点「连接」。未选择记住密码时，每次显式连接都要输入；选中后在产品配置目录加密存储，支持忘记密码。主机身份发生变化时会阻止连接，不会发送密码或自动重新信任。SSH 掉线不自动登录。测试连接只使用已经建立的连接，不自动部署或登录。

Runtime 只监听目标机回环临时端口，由已认证的 SSH 通道拥有；断开、禁用或删除设备会关闭通道和本地转发，目标上保留已经上传的产物。Anywhere 后端和同宿主的内置引擎通过 Anywhere 本地回环转发使用原 Device HTTP 协议。普通 HTTP 设备的地址校验不放宽。

同一个 `@anywhere-x/engine-sdk` 通过统一设备接口提供文件、命令、交互终端和 MCP。SSH 负责连接、部署和传输，终端的打开、输入输出、尺寸和关闭仍走设备协议，HTTP 和 WS 使用同一组操作。普通命令和终端按远端 SSH 账号权限运行；仅当请求要求沙箱时才应用隔离规则，目标机无法落实 Bubblewrap（`bwrap`）规则时拒绝本次请求，不降级。交互终端另需目标机有可用的 PTY。数据根用于存放运行数据和解析相对路径。通用文件接口遵从远端 SSH 账号的操作系统权限。引擎按会话权限约束 Agent 文件工具。安装时请选择独立的数据根，与 Runtime 安装目录分开。

<a id="resource-preparation-before-sending"></a>

## 发送前的资源准备

Anywhere 本机提供全局工具配置、规则、技能和子智能体。每次发消息从当前工作目录读取 `AGENTS.md`、`.agents/rules/` 下的规则、`.agents/skills/` 下的技能、`.agents/agents/` 下的子智能体和 `.agents/mcp.json`。同名的全局资源优先。

HTTPS 直连的 POSIX 设备声明支持命令执行时，优先通过一次 Bash 调用读取这些位置。缺少 Bash、命令执行失败或结果不完整时，经同一 Device 改用文件接口，最多并行六个文件操作。反向 WS 设备通过文件接口按绑定的文件权限读取。本机、只提供文件能力或使用 Windows 路径的设备也走文件接口。

远端仓库 MCP 只发现，不自动执行。普通本机及仓库技能不参与发布版本管理，产品不计算哈希，也不向引擎下发 `version`。已有跨设备副本仍按引擎的无版本规则复用。新建设备使用 12 位短 UID；已有设备 ID 和工作区绑定保留。

## stdio MCP

在 Anywhere 设置中添加并显式启用产品自管的 stdio MCP。为跨机启动填目标设备上的绝对命令路径和参数，启动目录固定为 SSH 登录账号的主目录，不随会话工作区改变。Agent 发现工具时，Device Runtime 用目标 SSH 登录账号启动 MCP 进程，通过 stdin/stdout 进行握手和调用，无需用户预先启动。与本地 stdio MCP 一样，此进程不在 Agent 命令沙箱内，因此只应配置可信的程序。项目扫描出的 stdio 配置不会自动启动。增删或修改 stdio MCP 配置后，先断开并重新连接 SSH 设备，再开始发现工具；授权绑定到本次连接启动的 Runtime。

<a id="new-devices"></a>

## 新设备

在 Anywhere 的设备设置中添加「SSH 设备」。Anywhere 通过 SSH 安装 Runtime，使用当前引擎验证 HTTPS，再将设备加入目录。Runtime 被手动停止后，可在设备卡片上点「启动」。运行条件和证书配置见 [HTTPS 设备](https-devices.zh.md)。

<a id="saved-desktop-ssh-devices"></a>

## 已保存的桌面 SSH 设备

已有桌面 SSH 设备可在内置引擎中继续使用。用户授权配置共享且桌面连接在线时，原有远程会话仍可通过桌面的反向 WebSocket 使用该设备。需要退出 Anywhere 后继续运行时，使用独立安装的 HTTPS 设备。

<a id="build-verification"></a>

## 构建验证

macOS 和 Windows 正式发布必须携带与引擎配对的 Rust Linux x64 Device 安装包，目标为 glibc 2.28 或更新版本。包格式和构建入口见[验证说明](../reference/verification.zh.md)的「Rust Device 的 Linux 安装包」。

- macOS 正式打包默认取已安装的 `@anywhere-x/device-linux-x64` 平台包里的 Linux x64 Device，不编译任何东西。Windows 正式打包默认从 `release/rust-device-runtime/` 读取。两者都可用 `--rust-device-runtime-dir <目录>` 指定预构建包。
- 打包检查归档 SHA-256、成员、ELF 头、解包字节，以及包声明的是本构建的协议身份（两个版本号）。独立校验默认从 `release/rust-device-runtime/` 读取。
- macOS 的 `--check-app` 和 Windows 的 `--acceptance-preview` 是可省略安装包的本地验收入口。

可以独立检查安装包与本构建已安装的各包所声明的协议是否配对。

```sh
./package-mac.sh --check-rust-device-runtime
npm --prefix desktop run package:win -- --check-rust-device-runtime
```

Bubblewrap 的内核隔离需在引擎仓库的 Linux 环境以 `ANYWHERE_TEST_REQUIRE_BUBBLEWRAP=1` 运行 Native Sandbox 用例。文件上传默认覆盖，以最后一次成功发布为准。仅新建通过 `createNew: true` 原子发布，目标已存在时返回 `FILE_CONFLICT`。
