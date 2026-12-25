# 注册 MCP

产品支持 STDIO 与 HTTP MCP。产品自管配置位于数据根 mcp.json，根对象是
mcpServers。项目配置位于 `.agents/mcp.json`。
设置页可管理自管 MCP；发现来源只读并可启停。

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

command 是可执行命令，args 是字符串数组。引擎所在主机需具备命令和所需文件。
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

当前引擎凭据位置是 auth，产品将 Authorization Bearer 令牌封存后映射过去。
其它自定义 headers 没有当前引擎落点，不能把本地探活支持的请求头视为会话支持。

项目与发现来源可用 Cursor/Claude 的 type 代替 transport。扫描支持 command/args、
url、env、headers 及 `${env:NAME}`、`${NAME}`、`${NAME:-default}`、`${userHome}`、
`${workspaceFolder}` 插值；工作目录插值只在已知项目根时展开。
产品自管文件使用明确的 transport，建议通过设置页填写凭据。

本机全局发现读取用户目录 `.agents/mcp.json`、`.cursor/mcp.json` 和 `.claude.json` 的顶层
mcpServers。远端工作区的 `.agents/mcp.json` 仅用于发现候选 MCP。
Server 名使用字母数字、连字符或下划线，避免点、斜杠和连续双下划线。

写完后再发消息验证运行期工具准备。产品探活只做后端本地连接和列工具，STDIO
环境与引擎会话可能不同。当前没有 MCP 沙箱豁免、网络域名开关、清单预注册或自定义
引擎调用超时配置；使用真实设备和权限边界处理执行安全。
