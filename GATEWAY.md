# dsh-my-features 本机 API 网关说明

## 设计边界

网关实现完全位于 `dsh-my-features` 的 `lib/gateway.js` 与 `lib/runtime-protocol.js`：

- `lib/gateway.js`：独立 HTTP 监听器、路由、Key 鉴权、请求体限制、CORS、SSE 心跳、取消传播、绑定重试、错误响应、可选 LAN 中继和生命周期清理。
- `lib/runtime-protocol.js`：OpenAI Chat / Responses、Anthropic Messages 与宿主 `llm.stream` 之间的协议转换。
- `lib/index.js`：插件注册、配置校验、Key 的 credentials 记录持久化与内存缓存、模型目录、状态接口和会话删除路由。

代码没有导入、调用、共享进程内服务或读取外部免费模型插件的任何文件。

## 启动与注册

插件包名与插件行 `name` 均为 `dsh-my-features`，Loader 行 id 为 `my-features`。`apply` 声明 `webServer` 与 `llm` 依赖，并在 `ctx.effect` 中自动启动网关；插件卸载时关闭中继与网关连接。

默认端点：`http://127.0.0.1:18726`。

## 配置

```yaml
config:
  gatewayEnabled: true
  gatewayHost: 127.0.0.1
  gatewayPort: 18726
  gatewayProvider: ""
  gatewayModel: ""
  lanEnabled: false
  lanHost: 0.0.0.0
  lanPort: 0
```

`gatewayProvider` / `gatewayModel` 留空时，插件优先使用 DSH `agentDefaultModel` 服务的当前选择。显式请求体中的 `model` 优先于默认模型。`gatewayPort` 与 `lanPort` 均接受 0–65535；`0` 表示由操作系统分配端口。

## API

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 否 | 健康检查与运行状态 |
| GET | `/v1/models` | 是 | 模型列表 |
| POST | `/v1/chat/completions` | 是 | OpenAI Chat Completions |
| POST | `/chat/completions` | 是 | 同上兼容别名 |
| POST | `/v1/responses` | 是 | OpenAI Responses |
| POST | `/responses` | 是 | 同上兼容别名 |
| POST | `/v1/messages` | 是 | Anthropic Messages |
| POST | `/messages` | 是 | 同上兼容别名 |
| POST | `/v1/messages/count_tokens` | 是 | 本地 Token 估算 |
| POST | `/messages/count_tokens` | 是 | 同上兼容别名 |

鉴权支持 `Authorization: Bearer <key>` 或 `x-api-key: <key>`。

## 错误与响应

- OpenAI 路由返回 `{ "error": { "message", "type", "param", "code" } }`。
- Anthropic Messages 路由返回 `{ "type": "error", "error": { "type", "message" } }`。
- 常见状态码：`400` 请求无效、`401` Key 缺失或无效、`404` 路由不存在、`413` 请求体过大、`502` 上游模型失败、`503` 网关或 Host LLM 未启用、`508` LAN 环路。
- 流式响应使用 SSE，并定期发送注释心跳；客户端断开时会中止宿主模型流。

## Key 与 LAN 中继

- 本机 Key 与 LAN Key 独立生成。
- Key 优先通过 DSH `credentials.readRecord` / `modifyRecord` 持久化；服务不可用时保留在当前 Host 进程内存中，并记录内存态警告。两种情况都不写入 profile 配置，公开状态接口也只返回指纹。
- `/health` 不需要 Key；其余公开 API 均需要 Key。
- LAN 中继默认关闭，使用独立 Key，并只转发模型 API 路径。
- 中继转发到 `127.0.0.1` 时替换为本机 Key，因此局域网客户端不会获得本机 Key。
- 中继携带环路标记，目标端口与本机网关端口相同时拒绝启动或转发。

## 安全注意事项

当前版本已接入 DSH `credentials` 记录作为 Key 存储；若该服务未挂载或写入失败，Key 仍会在当前进程内有效，但重启后可能重新生成。公开状态接口只返回指纹；完整 Key 的查看或管理应继续限制在同源且经过身份校验的 Host 管理界面中。

不要将 `gatewayHost` 改成非回环地址。网关会拒绝非回环绑定；需要跨设备访问时只启用 `lanEnabled`，并使用独立的 LAN Key。

## 配置面板

插件在 DSH **Settings**（设置）页面的左侧导航栏中注册了配置面板（`settings.section` slot，id: `my-features`），与 WorkBuddy Gateway、Qwen 等插件使用相同的机制。面板提供：

- 网关开关、监听地址、端口
- 默认 Provider / Model（留空使用 DSH 当前默认模型选择）
- 局域网中继开关、地址、端口
- 运行状态显示（正在监听 / 未运行 / 实际端口 / 错误信息）
- 保存按钮（通过 `ConfigPageForm.set` 或 `configEditor.edit` 持久化）

如果设置页面未显示「本机 API 网关」条目，请确认：
1. DSH 版本 ≥ 0.3.0-rc.4（`settings.section` slot 在此版本引入）
2. `package.json` 的 `dsh.client.inject` 包含 `@deepseek-ai/dsh-client-ui-plugin-manager`
3. 浏览器已加载最新客户端代码（重启 DSH 或刷新页面）
