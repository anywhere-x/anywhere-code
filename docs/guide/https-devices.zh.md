# HTTPS 设备

[English](https-devices.md) | 中文

设备提供工作目录和运行环境。Anywhere 保存设备目录和长期身份，用配套的 `@anywhere-x/*` SDK 直连 HTTPS，处理文件浏览和交互终端。引擎执行任务时从自己的网络位置连接设备。Anywhere 的「测试连接」用所选引擎探测，确认这个引擎能否访问设备。已有设备的连接信息可以复制到另一套 Anywhere。

<a id="installing-the-runtime"></a>

## 安装 Runtime

在设备设置里点击「添加设备」，选择「通过 SSH 安装」。填写 SSH 主机和用户名，核对主机指纹并输入密码。Anywhere 安装 Runtime、生成凭据并保存 SSH 管理记录。服务可以从设备卡片启动。SSH 默认端口为 `22`，HTTPS 默认端口为 `9443`，数据根默认是 `~/.anywhere-code/device-ws`。在「高级设置」可更改这些值。

Anywhere 用 SSH 账号的现有权限创建或使用数据根。数据根的访问权限由 Linux 服务器管理。程序、安装状态、证书和私钥存放在数据根的 `.anywhere-device-runtime/` 下。Anywhere 创建私有安装目录时使用 `0700`，私钥使用 `0600`。普通安装和启动使用可登录的 Linux x64 非 root 账号、glibc 2.28 或更新版本、OpenSSL 及常用 Linux 工具。安装器使用协议版本与本构建声明配对的 Linux Runtime 归档（`protocol_version` 与 `local_ipc_version`）。

安装完成后，Rust Device 保持停止，等待从设备卡片显式启动。选择产品和引擎都能访问的空闲 HTTPS 端口。若安装目录、设备身份或端口发生冲突，Anywhere 会拒绝安装并保留已有文件。旧设备记录不提供原位转换或自动重装。

<a id="starting-stopping-and-updating"></a>

## 启动、停止和更新

设备卡片显示 HTTPS 探测状态。「启动」使用安装时保存的 SSH 地址和主机指纹。登录后，产品和引擎分别通过 HTTPS 验证设备身份和凭据，确认接通的是本次启动的实例。产品还会读取配置的数据目录，确认可以使用。SSH 主机指纹变化时，管理请求会在密码认证前被拒绝。

「停止 Runtime」结束当前实例，影响使用它的终端和任务。「更新 Runtime」通过 SSH 核对并替换程序包，沿用设备身份、安装位置和凭据。正在运行的设备会重启并通过 HTTPS 核验，停机更新会保留停止状态。「在 Anywhere 中停用」只影响 Anywhere 使用该设备。

在 Runtime 按协议版本配对之前安装的 Runtime，可以像其他 Runtime 一样原地更新。它的设备记录没有协议版本；正因为缺这个版本，Runtime 才报告协议不兼容，更新会写入新程序包的版本。一个 Runtime 是否需要更新，只由协议版本决定：设备卡片显示设备报告的版本，两者不同时在本构建要求的版本旁标出。设备上是哪个程序包构建不参与比较，因此同一协议重新构建或重新打包不会显示为更新。

更新是在现有安装之上的一次安装，不依赖之前装的是什么。来自旧版产品的设备记录、之前的程序包已从设备上消失的记录、程序包详情无法读取的记录，更新方式都相同；没有恢复步骤，也没有需要保留的备份。更新失败时，没有进程在运行，设备已指向新程序包：处理报告的原因（最常见是 HTTPS 端口被占用）后再次执行「更新 Runtime」。只有当 Anywhere 报告安装记录没有安装位置时，才无法在原地管理该 Runtime，检查 SSH 连接或密码都不会改变这一点。请在卡片菜单选「卸载 Runtime」后重新安装设备；没有这一项时，选「删除设备」后重新安装。两者都不会删除设备上的数据。

通过产品安装的设备由手动管理入口启动，不注册 systemd 服务或开机自启。文件原语和获准的无沙箱命令使用设备进程当前 Linux 账号的权限。需要账户级隔离时，使用独立 Linux 账号。Linux 原生验收见 [验证说明](../reference/verification.zh.md#https-device-installation-and-verification)。

<a id="certificates-and-tokens"></a>

## 证书和令牌

安装时，Anywhere 生成随机访问令牌，通过已核验的 SSH 会话交给设备。设备生成专用 CA，并签发带实际 DNS 名或 IP 的服务器证书。私钥保留在设备上，安装回执返回 CA 公共证书。产品密封保存令牌，传给已授权的引擎时再次密封。引擎校验证书链、有效期和地址，校验失败时拒绝连接。

<a id="adding-the-same-device-in-another-anywhere-installation"></a>

## 在另一套 Anywhere 中添加同一台设备

在设备卡片的「更多操作」菜单选择「复制连接信息」。在另一套 Anywhere 打开「添加设备」，点右上角的「粘贴配置信息」。把 JSON 粘贴到弹出的编辑器中，点「确认」。Anywhere 会切换到对应的设备类型并填好表单。可检查或修改表单，再点底部的「添加设备」。Anywhere 验证设备身份、协议和数据根目录的读取权限后保存。连接信息包含设备访问令牌，请通过可信渠道分享。

- HTTPS 设备使用引擎可访问的 HTTPS 地址与令牌。经 SSH 安装的 Runtime 走直连 HTTPS 路径。
- WebSocket 设备通过登记它的原引擎接入。接收端需要添加相同地址和产品的引擎。本机在某条远程连接已启用 `local_device` 且实际就绪时，可按该连接复制。本机反向 Runtime 需要保持连接。授权与观察流的区别见“会话固定引擎设计”。

<a id="manually-adding-an-existing-runtime"></a>

## 手动添加已有的 Runtime

打开「添加设备」，选择「HTTP(S) 设备」选项卡，填写 `https://设备地址:端口`、数据目录和访问令牌。使用系统已信任的证书时，可留空「CA 证书」。使用自建 CA 时，粘贴签发该设备证书的 CA 公共 PEM。给 IP 地址签发证书时在 SAN 中使用 `IP:…`，域名使用 `DNS:…`。服务器证书和对应私钥安装在设备侧。下面以 `device.example.net` 为例，生成一个专用 CA 和一张叶证书。请把示例地址替换为引擎实际访问的地址。

```sh
umask 077
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -out device-ca.key
openssl req -new -x509 -sha256 -key device-ca.key -days 3650 \
  -subj '/CN=Anywhere Device CA' -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' -out device-ca.pem
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -out device.key
openssl req -new -key device.key -subj '/CN=device.example.net' -out device.csr
printf '%s\n' 'subjectAltName=DNS:device.example.net' 'basicConstraints=critical,CA:FALSE' \
  'keyUsage=critical,digitalSignature' 'extendedKeyUsage=serverAuth' > device-cert.ext
openssl x509 -req -sha256 -in device.csr -CA device-ca.pem -CAkey device-ca.key \
  -CAcreateserial -days 90 -extfile device-cert.ext -out device.pem
```

独立部署 Rust Device 时，通过 `anywhere-device http` 的 `--tls-cert-file` 和 `--tls-key-file` 指定设备证书和私钥，用 `--credential-sha256-file` 指定仅运行账号可读的访问令牌 SHA-256 文件。文件包含十六进制摘要。按需通过 `--run-profile-file` 提供运行配置。把 `device-ca.pem` 填入 Anywhere 后，可用所选引擎执行「测试连接」。手动签发的证书由部署者更新，随后重启 Device 载入新证书。

<a id="troubleshooting-installation-or-startup-failures"></a>

## 排查安装或启动失败

使用安装时的 Linux 账号核对数据根及其 `.anywhere-device-runtime/` 目录的归属和权限。若提示端口占用，用 `ss -ltnp` 核对当前监听者和设备配置。状态文件和备份可能包含令牌和私钥，排查记录只保留必要的路径、端口和错误码。

更新失败时，阅读报告的原因，处理后再次执行「更新 Runtime」；更新不保留备份，也没有恢复步骤。删除 Anywhere 里的设备记录只移除该产品目录项。需要结束实例时，先从设备卡片执行「停止 Runtime」。
