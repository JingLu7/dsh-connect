# DSH Meoo Connect

把 **秒悟 Meoo** 接入 DeepSeek Harness 的模型选择器，使用的是 Meoo **官方公开的 Agent Open API**。

Meoo 是网页版产品，没有本地客户端可以复用，所以本插件不走「读本地登录态」的路线，而是用厂商文档明确支持的
**用户 API Key**（`meoo_ak_...`）调用 `https://meoo.com/open/v1`。**不涉及任何私有接口、内部推理桥、
客户端伪装或凭据提取。**

## 为什么这样可行

Meoo 开放平台文档提供了完整的第三方接入契约：

| 用途 | 接口 |
| --- | --- |
| 列出 / 创建项目 | `GET /projects`、`POST /projects` |
| 查询模型与性能档位 | `GET /projects/{project_id}/agent/capabilities` |
| 启动会话 | `POST /projects/{project_id}/agent/runs` |
| 订阅回复事件流 | `GET /projects/{project_id}/agent/runs/{run_id}/events`（SSE） |

鉴权统一为 `Authorization: Bearer <meoo_ak_...>`。这正是文档中「用户 API Key：个人测试、临时调试、个人 CLI」场景。

## 架构

```
DSH Agent
  ↓ Anthropic/OpenAI 工具链
pi-ai (openai-completions)
  ↓ POST http://127.0.0.1:<随机端口>/v1/chat/completions
本插件本地代理
  ↓ POST https://meoo.com/open/v1/.../agent/runs   （官方 API）
Meoo Agent Run
  ↓ SSE: message.delta / message.snapshot / run.completed
本地代理转 OpenAI 流式分片
```

一次 DSH 回合 = **一次 Agent Run**。

## 配置

1. 在 Meoo 中打开「**设置 → API 密钥**」，创建密钥，Scope 至少勾选
   `project.read`、`project.write`、`agent.run`、`agent.read`。
2. 写入 `%USERPROFILE%\.dsh\meoo-connect.json`：

```json
{
  "apiKey": "meoo_ak_你的密钥",
  "projectId": "",
  "speedTier": "standard",
  "disableCloud": true,
  "yolo": false
}
```

| 字段 | 说明 |
| --- | --- |
| `apiKey` | Meoo API Key；也可用环境变量 `MEOO_API_KEY`（优先级更高） |
| `projectId` | 留空则自动挑选（或创建）一个 `web` 项目，并把结果写回本文件 |
| `speedTier` | 未在模型 ID 中体现时的兜底档位：`fast` / `standard` / `deep` |
| `disableCloud` | 默认 `true`，本次 Run 禁用 Meoo Cloud 能力，避免生成云确认卡 |
| `yolo` | 默认 `false`，是否让 Agent 使用服务端预置自动决策 |

模型列表来自 `agent/capabilities`，**不硬编码**。每个模型会按三档性能各出现一次，
显示为 `模型名 · 快速 / 标准 / 深度`，DSH 中的模型 ID 形如 `qwen3.7-plus::deep`。

## 请求与计费行为

- **不重试**：启动 Run 失败或事件流异常会直接报错。官方文档指出 `Idempotency-Key` 用于同一逻辑消息的
  安全重试；本插件每次新消息生成新键，且不做自动重试，因此不会意外重复计费。
- **每次 Run 都携带完整对话**：Meoo 没有「聊天补全」接口，插件把 DSH 对话压平成一条 `message` 发送，
  不依赖服务端会话记忆（`conversation_id` 未使用）。
- **积分消耗**：Meoo Run 按积分计费，会通过 `run.usage` 事件结算。DSH 侧成本显示为 0，实际消耗以 Meoo 账单为准。

## 已知限制

- Meoo 是**建站 Agent**，不是通用聊天模型。插件在提示词里要求它「纯文本作答、非明确要求不建文件」，
  但它是自主 Agent，仍可能执行工具。DSH 侧拿到的只有公开回复文本。
- **工具调用不可用**：Meoo 不输出 OpenAI `tool_calls`，DSH 的本地工具无法通过这条通道执行。
- **图片输入不支持**：`input` 声明为 `["text"]`。
- 若 Run 返回 `run.input_required`（Agent 需要人工问答或确认），插件会取消该 Run 并报错，
  引导你到 Meoo Web 处理。
- 模型目录缓存到 `%USERPROFILE%\.dsh\meoo-connect-state.json`，30 分钟内不重复拉取。

## 安全要求

官方文档要求：**API Key 只保存在可信环境**，不要写入前端、日志或构建产物。本插件从本地配置文件读取，
不打印密钥；HTTP 错误只带 `X-Meoo-Trace-Id`、状态码与错误码，便于排障。

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | 插件主体：API 客户端、项目/模型解析、SSE 消费、OpenAI 兼容代理、pi-ai Provider |
| `cordis.patch.yml` | 向 profile 注入一行插件注册（不改默认模型） |
| `locale/{zh,en}.json` | 插件标题与说明 |
| `icon.svg` | 插件图标 |
| `VERIFICATION-2026-12-03.md` | 实测记录：每一步的接口、状态码、远端请求数与 Run 数 |