# commandcode-proxy

一个只监听本机的通用 OpenAI 兼容代理服务：把 OpenAI Chat Completions 请求翻译成 Command Code 的私有网关协议，让各种 Agent 工具和客户端（如 OpenClaw、Hermes、PI、WorkBuddy 等）可以直接接入并使用 Command Code **Go 套餐**的模型。任何支持配置 OpenAI 兼容 Base URL 的 Agent / 客户端都可以使用，不绑定某一个客户端。

> **非官方项目**，与 Command Code 官方无关。`/v1/generate`（以及旧版 `/alpha/generate`）是 Command Code CLI 使用的私有接口，没有稳定性保证，上游协议变更可能导致代理失效。通过本项目接入是否符合 Command Code 的服务条款，请自行确认。

## 背景

Command Code 的 Provider API 是标准 OpenAI 兼容接口，但 Go / GOAT / Pro 等订阅套餐不能直接调用 `/provider/v1/chat/completions`，会返回 `403 upgrade_required`，只能走 CLI 使用的私有网关：

- 请求体是 Command Code 自定义结构，不是标准 `messages` / `tools`
- 需要 CLI 身份请求头（`x-command-code-version`、`x-cli-surface` 等）
- 响应是逐行 JSON 事件（`text-delta` / `reasoning-delta` / `tool-call` / `finish-step` / `finish`），不是 OpenAI SSE

本代理负责这两个方向的协议转换：

```text
OpenAI 兼容 Agent 客户端（OpenClaw / Hermes / PI / WorkBuddy 等）
  │  POST http://127.0.0.1:18790/v1/chat/completions
  ▼
commandcode-proxy（server.mjs，仅监听 127.0.0.1）
  │  POST https://api.commandcode.ai/v1/generate   （默认 v1；legacy 回退 /alpha/generate）
  ▼
Command Code 网关
```

## 功能

- **通用 Agent 接入**：本地 HTTP 服务，任何支持自定义 OpenAI 兼容 Base URL 的 Agent 客户端（OpenClaw、Hermes、PI、WorkBuddy 等）均可接入
- **OpenAI Chat Completions**：流式（SSE）与非流式，支持 `stream_options.include_usage`
- **推理内容**：`reasoning-delta` ↔ `reasoning_content`
- **工具调用**：`tools` / `tool_calls` ↔ `input_schema` / `tool-call`，可选参数自动按原始 schema 处理
- **推理档位**：`reasoning_effort` 仅当模型目录声明了该档位且不是 `off` 时透传
- **图片输入**：仅支持 `data:<mime>;base64,...` 形式的图片，远程图片 URL 会被忽略
- **模型列表**：`GET /v1/models` 读取 `models.json`，附带 `GET /health`
- **无第三方依赖**：只用 Node.js 原生 HTTP / fetch，`npm install` 都不需要
- **密钥不进仓库**：每次请求时从环境变量或本机凭据文件读取

## 环境要求

- Node.js **18+**（使用全局 `fetch`、`AbortSignal.timeout` 等；开发机实测 Node v24.21.0）
- Windows 下附带 `start.cmd` / `start.vbs` 便捷启动脚本；其他系统直接 `node server.mjs`

## 快速开始

### 1. 配置 API Key

按以下顺序解析，二选一即可：

1. 环境变量 `COMMANDCODE_API_KEY`
2. 项目自己的凭据文件：默认 `~/.commandcode-proxy/credentials.json`，可用 `COMMANDCODE_CREDENTIALS_FILE` 指定其他路径。JSON 格式：

```json
{
  "refs": {
    "COMMANDCODE_API_KEY": "user_xxxxxxxxxxxxxxxx"
  }
}
```

key 在每次请求时重新读取，换 key 不必重启代理。

Windows PowerShell 创建凭据文件示例（把占位符换成真实 key）：

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.commandcode-proxy" | Out-Null
@'
{
  "refs": {
    "COMMANDCODE_API_KEY": "user_xxxxxxxxxxxxxxxx"
  }
}
'@ | Set-Content -Encoding UTF8 "$env:USERPROFILE\.commandcode-proxy\credentials.json"
```

PowerShell 临时设置：

```powershell
$env:COMMANDCODE_API_KEY = "user_xxxxxxxxxxxxxxxx"
node server.mjs
```

### 2. 启动

```powershell
node server.mjs     # 在项目目录内前台启动，看控制台
```

或使用脚本（需 `node` 在 PATH 中）：

| 文件 | 作用 |
|---|---|
| `start.cmd` | 前台启动，保留控制台窗口；`Ctrl+C` 停止 |
| `start.vbs` | 后台独立启动，窗口隐藏（WScript 调 node.exe） |

启动后监听 `http://127.0.0.1:18790`，并写入日志 `proxy.log`。

### 3. 验证

```powershell
curl.exe -s http://127.0.0.1:18790/health
# {"ok":true,"models":67,"keyConfigured":true,"upstream":"https://api.commandcode.ai","version":"1.96.2","apiMode":"v1","endpoint":"/v1/generate"}

curl.exe -s http://127.0.0.1:18790/v1/models
```

发一条最小对话：

```powershell
curl.exe -s http://127.0.0.1:18790/v1/chat/completions `
  -H "Content-Type: application/json" `
  -d '{"model":"deepseek/deepseek-v4.1-flash","stream":false,"messages":[{"role":"user","content":"OK"}]}'
```

## 配置项（环境变量）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PROXY_HOST` | `127.0.0.1` | 监听地址。**不要改成 `0.0.0.0`**，代理没有鉴权 |
| `PROXY_PORT` | `18790` | 监听端口；修改后客户端 `baseUrl` 要同步改 |
| `COMMANDCODE_BASE_URL` | `https://api.commandcode.ai` | 上游地址（也可指向本地 mock 网关做测试） |
| `COMMANDCODE_API_KEY` | 空 | 优先使用；未设置时读取凭据文件 |
| `COMMANDCODE_CREDENTIALS_FILE` | `~/.commandcode-proxy/credentials.json` | 项目自己的凭据文件（JSON，`refs.COMMANDCODE_API_KEY`） |
| `COMMANDCODE_API_MODE` | `v1` | `v1` = `/v1/generate` + CLI 身份头；`legacy` = `/alpha/generate` 回退 |
| `COMMANDCODE_CLI_VERSION` | `1.96.2` | v1 的 `x-command-code-version`；兼容旧变量 `COMMANDCODE_VERSION` |
| `COMMANDCODE_CLI_SURFACE` | `cli` | v1 的 `x-cli-surface` |
| `COMMANDCODE_PROJECT_SLUG` | 当前工作目录名 | v1 的 `x-project-slug` |
| `COMMANDCODE_TASTE_LEARNING` | `false` | v1 的 `x-taste-learning` |

> Command Code 升级后如果出现 `upgrade_required` 或 harness 403，优先检查 `COMMANDCODE_CLI_VERSION` 和 `COMMANDCODE_API_MODE`。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health`、`/v1/health` | 状态：模型数、key 是否已配置、上游地址、API 模式、端点；不回显 key |
| GET | `/v1/models` | OpenAI 格式模型列表，字段含 `id`、`name`、`context_length` |
| POST | `/v1/chat/completions`、`/chat/completions` | 对话补全，兼容 OpenAI 请求/响应结构 |

支持的请求字段：

- `model`（必填）、`messages`、`tools`
- `stream`（默认按流式处理；显式 `false` 时汇总成完整 `chat.completion`）
- `stream_options.include_usage`
- `temperature`、`max_tokens` / `max_completion_tokens`（默认 64000）
- `reasoning_effort`（受模型 `efforts` 限制）

错误响应沿用 OpenAI 的 `{ "error": { "message", "type", "param", "code" } }` 结构：缺少 key 返回 401 `missing_api_key`；模型不存在返回 400 `model_not_found`；上游 401/403 原样透传；其他上游错误返回 502。请求体上限 24 MB，上游超时 300 秒。

## 客户端接入（通用）

代理对客户端是通用的：只要某个 Agent 工具 / 客户端支持配置 **OpenAI 兼容的 Chat Completions** 接口（自定义 Base URL、API Key、模型名），就可以接入，不绑定 OpenClaw。

常见可接入的 Agent / 客户端（仅作示例，具体配置字段名以各自文档为准）：

| 客户端 | 接入方式 |
|---|---|
| OpenClaw | 在 `models.providers` 中添加 OpenAI 兼容 provider，见下方示例 |
| Hermes | 配置 OpenAI 兼容 Base URL、API Key 和模型名即可 |
| PI | 配置 OpenAI 兼容 Base URL、API Key 和模型名即可 |
| WorkBuddy | 配置 OpenAI 兼容 Base URL、API Key 和模型名即可 |
| 其他客户端 / SDK / Agent 框架 | 支持 OpenAI Chat Completions 的均可接入 |

通用配置参数：

| 参数 | 值 |
|---|---|
| Base URL | `http://127.0.0.1:18790/v1` |
| API Key | 任意占位值（如 `local-proxy`）：代理不校验 loopback 请求，真正的 key 由代理自己读取 |
| 模型名 | `models.json` / `GET /v1/models` 中的 `id`，例如 `deepseek/deepseek-v4.1-flash`、`recursive/flint-v1.1:free` |
| 接口类型 | OpenAI 兼容 / Chat Completions |

接入前提：客户端需要支持自定义 OpenAI Base URL，并使用 Chat Completions 接口；只支持 OpenAI Responses API 的客户端无法直接接入。

### OpenClaw 配置示例

`openclaw.json` 的 `models.providers` 中加一个 OpenAI 兼容 provider，模型条目从 `models.json` 复制：

```json
{
  "models": {
    "providers": {
      "commandcode-proxy": {
        "baseUrl": "http://127.0.0.1:18790/v1",
        "apiKey": "local-proxy",
        "api": "openai-completions",
        "timeoutSeconds": 300,
        "models": [
          { "id": "deepseek/deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash (latest)", "input": ["text"], "contextWindow": 1000000 }
        ]
      }
    }
  }
}
```

- `apiKey` 可随便填（例如 `local-proxy`）：代理不校验 loopback 请求，真正的 key 由代理自己读取。
- OpenClaw 的 `modelPolicy.allow` 需要包含 `commandcode-proxy/*`，否则默认模型列表不会显示这些模型。
- OpenClaw 以第一个 `/` 拆分 `provider/model`，所以模型 ID 自带 `/` 没有问题：`commandcode-proxy/deepseek/deepseek-v4.1-flash`。

## 协议翻译

### 请求

| OpenAI | Command Code |
|---|---|
| `system` / `developer` | 合并进 `params.system` |
| `user` 文本 | `{ role: "user", content: "..." }` |
| `user` data URL 图片 | `{ type: "image", image, mimeType }` |
| `assistant` 文本 / `reasoning_content` | `text` / `reasoning` 内容块 |
| `assistant.tool_calls` | `tool-call` 内容块（`toolCallId`、`toolName`、`input`） |
| `tool` 消息 | `tool-result` 内容块（`toolCallId`、`toolName`、`output.text`） |
| `tools[].function.parameters` | `input_schema`；可选属性包装为可空（`anyOf: [schema, null]`） |

v1 模式请求头：

```text
authorization: Bearer <COMMANDCODE_API_KEY>
content-type: application/json
user-agent: cli
x-command-code-version: 1.96.2
x-cli-environment: production
x-cli-surface: cli
x-project-slug: <cwd basename>
x-taste-learning: false
x-session-id: sess_<16位hex>
```

legacy 模式使用旧头：`x-command-code-version: 1.74.0`、`x-co-flag: false`、`user-agent: commandcode-proxy/0.1`。

### 响应

| 网关事件 | OpenAI |
|---|---|
| `text-delta` | `delta.content` |
| `reasoning-delta` | `delta.reasoning_content` |
| `tool-call` | `delta.tool_calls[]`（参数一次给出） |
| `finish-step` / `finish` | usage + `finish_reason` |
| `finish` | 结束并发送 `data: [DONE]` |

工具调用参数中，客户端 schema 声明为可选且不允许 `null` 的字段若为 `null` 会被丢弃。

## 模型目录

`models.json` 是代理启动时加载的模型白名单，每条记录：

```json
{
  "id": "deepseek/deepseek-v4.1-flash",
  "name": "DeepSeek V4.1 Flash (latest)",
  "contextWindow": 1000000,
  "imageInput": false,
  "efforts": ["off", "high", "max"]
}
```

仓库内附带 2026-12-17 生成的 67 个 Go 套餐模型（其中 5 个为免费模型）。需要更新时：

```powershell
node gen-models.mjs                # 写回脚本同目录的 models.json
node gen-models.mjs models.test.json   # 或写到指定文件
```

`gen-models.mjs` 无第三方依赖：拉取 Command Code 公开的客户端模型目录（`/provider/v1/models?view=client`），保留 `minimumPlan` 为 `individual-go` 且未被隐藏的模型，按 `id` 排序后写入。可用 `COMMANDCODE_CATALOG_URL` 覆盖目录地址。

更新 `models.json` 后需要**重启代理**（`MODELS` 只在启动时读取一次）。客户端侧的静态模型列表不会自动同步。

## 目录结构

```text
commandcode-proxy/
├─ server.mjs        # 代理主程序
├─ models.json       # Go 套餐模型目录（启动时加载）
├─ gen-models.mjs    # 重新生成 models.json
├─ start.cmd         # Windows 前台启动
├─ start.vbs         # Windows 后台启动
├─ proxy.log         # 运行日志（自动生成，已 gitignore）
├─ LICENSE           # AGPL-3.0-or-later
└─ .gitignore
```

## 日志

写入脚本同目录的 `proxy.log`：启动信息、每次请求的模型 / 状态码 / 耗时、上游错误正文（截断到 300 字符）和流式错误。**不记录 key、请求头或对话正文**。

## 已知限制

- **非官方适配**：私有网关没有稳定性承诺；上游拒绝 CLI 身份头时请求会失败（403）
- **仅面向 Go 套餐**：Provider API 可直接用官方端点，不需要本代理；GOAT / Pro 套餐是否适用请自行确认
- **无鉴权**：任何本机进程都能通过代理使用已配置的 key；默认只绑 loopback，不要暴露到局域网 / tailnet / 公网
- **图片**：只支持 data URL；远程图片 URL、工具结果中的图片会被忽略
- **连接参数**：`x-project-slug` 和请求体里的 `workingDir` 取自**启动时的当前工作目录**，不是脚本目录
- **不统计计费**：实际按 Command Code 套餐计费
- **非流式为汇总实现**：上游始终按流式请求，`stream: false` 在代理内汇总后一次返回
- **v1 默认**：`legacy` 模式下 Go 套餐会被上游拒绝（403），仅用于回退 / 对照

## 故障排查

| 症状 | 检查 |
|---|---|
| `/health` 返回 `keyConfigured: false` | `COMMANDCODE_API_KEY` 或凭据文件中的 `refs.COMMANDCODE_API_KEY` 是否存在 |
| 请求返回 `missing_api_key` | 同上 |
| `403 upgrade_required` / Go plan harness 提示 | 检查 `COMMANDCODE_API_MODE`（应为 `v1`）与 `COMMANDCODE_CLI_VERSION` 是否跟随当前官方 CLI |
| `model_not_found` | 模型 ID 是否在 `models.json` 中 |
| 工具调用参数不对 | 查看 `proxy.log` 与原始 tool schema |
| 端口冲突 | 改 `PROXY_PORT`，同时改客户端的 `baseUrl` |
| 启动脚本找不到 node | 把 node 加入 PATH，或用完整路径执行 `node server.mjs` |

日志查看：

```powershell
Get-Content .\proxy.log -Tail 50
```

## 许可证

本项目以 **GNU Affero General Public License v3.0（或更高版本）** 开源，详见 [LICENSE](LICENSE)。

Copyright (C) 2026 simonhuang1986

你可以自由使用、修改和二次开发本项目，但分发修改后的版本，或通过网络向其他用户提供修改后的版本时，必须以同一许可证公开对应的源代码。
