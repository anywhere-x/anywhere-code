# 注册 MCP

产品支持 STDIO 与 HTTP MCP。产品自管配置位于数据根 mcp.json，根对象是
mcpServers。项目配置位于 `.agents/mcp.json`。
设置页可管理自管 MCP；全局发现来源只读并可启停。

## 给子代理使用

先注册并启用服务，再在子代理 Markdown 文件头中用 `mcps` 选择服务名。下方 HTTP 示例对应 `mcps: [search]`。
这个字段不会启用已关闭的服务。`mcps: []` 表示一个都不选。详见[子代理的 MCP 服务选择](register-subagent.md#mcp-服务选择)。

## 服务定义

产品自管 STDIO 示例：

```json
{
  "mcpServers": {
    "filesystem": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/absolute/workspace"],
      "env": {"SERVICE_TOKEN": "replace-in-settings"},
      "startup_timeout": 30
    }
  }
}
```

command 是可执行命令，args 是字符串数组。执行该服务的设备需具备命令和所需文件。
STDIO env 会完整封存后交给引擎。startup_timeout 仅控制产品本地探活的握手和列工具
窗口，不代表引擎调用超时，也不随 MCP wire 下发。

产品自管 HTTP 示例：

```json
{
  "mcpServers": {
    "search": {
      "transport": "http",
      "url": "https://example.com/mcp",
      "headers": {"Authorization": "Bearer replace-in-settings"}
    }
  }
}
```

HTTP 的 `headers` 可包含 `Authorization` 和自定义请求头。产品逐项封存完整的头值再下发。请在设置页填写真实凭据，不要将它们提交到项目仓库。

项目与发现来源可用 Cursor/Claude 的 `type` 代替 `transport`。产品自管文件使用明确的 `transport`。
本机全局发现支持 `${env:NAME}`、`${NAME}`、`${NAME:-default}` 等环境变量写法。
项目文件用 `${workspaceFolder}`、`${workspaceFolderBasename}`、`${userHome}` 或 `${pathSeparator}` 引用设备路径。
项目服务声明里如果包含环境变量插值，扫描会跳过该服务，不会代入产品进程的环境变量。

本机全局发现读取用户目录 `.agents/mcp.json`、`.cursor/mcp.json` 和 `.claude.json` 的顶层
mcpServers。远端工作区的 `.agents/mcp.json` 仅用于发现候选 MCP。
Server 名使用字母数字、连字符或下划线，避免点、斜杠和连续双下划线。

写完后再发消息验证运行期工具准备。产品探活只做后端本地连接和列工具，STDIO
环境与引擎会话可能不同。当前没有 MCP 沙箱豁免、网络域名开关、清单预注册或自定义
引擎调用超时配置；使用真实设备和权限边界处理执行安全。

## 术语表

| 术语 | 含义 |
|---|---|
| `mcpServers` | MCP 配置文件中按服务名登记的服务定义 |
| `mcps` | 子代理文件中选择的服务名，不是服务定义 |
