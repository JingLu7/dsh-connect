# Meoo Connect 验证记录 — 2026-12-03

时间统一为 Asia/Shanghai（UTC+08:00）。所有请求均发往 Meoo **官方文档公开**的 `https://meoo.com/open/v1`，
使用用户在 Meoo「设置 → API 密钥」创建的 `meoo_ak_` 密钥。**未使用任何私有接口、内部桥或客户端伪装。**

## 结论

**接入成功。** DSH 插件本地代理可以把一次对话请求转成一次 Meoo Agent Run，并把 SSE 增量流式返回。

| # | 实验 | 方法 | 结果 | 远端请求 | Run |
| --- | --- | --- | --- | ---: | ---: |
| 1 | `MEOO-PROBE-001` | `GET /open/v1/projects?page_size=1`，**故意不带鉴权** | `401 application/problem+json`，`code=invalid_token`，含 `X-Meoo-Trace-Id`；契约与文档一致 | 1 | 0 |
| 2 | 凭据读取 | `GET /projects?page_size=20` 带 Bearer | `200`，`projects: 0`（账号下无项目） | 1 | 0 |
| 3 | 创建项目 | `POST /projects`，body `{"name":"DSH","type":"web"}` | `200`，`url_id = c47e56neelaw` | 1 | 0 |
| 4 | 模型目录 | `GET /projects/c47e56neelaw/agent/capabilities` | `200`，16 个模型、3 档（fast/standard/deep），默认 `auto` + `standard` | 1 | 0 |
| 5 | 本地模型列表 | 插件代理 `GET /v1/models` | `200`，48 条（16 模型 × 3 档） | 0 | 0 |
| 6 | 端到端流式调用 | 插件代理 `POST /v1/chat/completions`，`model=auto::fast`，stream，单条用户消息「只回复四个字：连接成功」 | `200`，4 个 SSE 分片，`finish_reason=stop`，**回复文本 `连接成功`** | 2（runs + events） | **1** |

远端 HTTP 请求合计 **7**；Agent Run **1**；未发生任何自动重试。

## 模型目录（`capabilities` 实际返回）

`auto`、`qwen3.8-flash`、`qwen4-max`、`qwen3.8-max`、`qwen3.7-max`、`qwen3.7-plus`、
`deepseek-v4.1-flash-1017`、`deepseek-v4-pro-0813`、`deepseek-v4-flash-0731`、
`moonshot/kimi-k3.1-pro`、`moonshot/kimi-k3`、`MiniMax/MiniMax-M3.1-Flash`、
`bigmodel/glm-5.3-flash`、`bigmodel/glm-5.3`、`glm-5.2-fast-preview`、`glm-5.2`

DSH 中每个模型按三档展开，ID 形如 `auto::fast`、`qwen3.7-plus::deep`。
模型 ID 未硬编码，均来自 `capabilities`，服务端调整后重启插件即可刷新。

## 过程中的问题与修正

1. **配置文件 BOM**：PowerShell `Set-Content -Encoding UTF8` 写入 BOM，导致 `JSON.parse` 报
   `Unexpected token ''`。改用 Node 以无 BOM UTF-8 重写后正常。这是本地文件编码问题，与 Meoo 无关。
2. **账号下无项目**：`GET /projects` 返回空数组。按文档 `POST /projects` 创建一个 `web` 项目后，
   `capabilities` 才可用。插件已在实现里保留同样的自动创建回退。
3. **端点可达性先验证**：先用一次未鉴权请求确认 401 错误契约（而不是直接猜鉴权方式），
   避免在凭据错误时反复试错。

## 计费提示

第 6 步消耗了 1 次 Agent Run 的积分。插件不做自动重试，每次 DSH 新消息生成新的 `Idempotency-Key`，
因此不会因重试重复计费。DSH 侧成本显示为 0，实际消耗以 Meoo 账单为准。

## 复现方式

```bash
# 1. 在 Meoo 设置 → API 密钥 创建 meoo_ak_ 密钥
# 2. 写入配置
%USERPROFILE%\.dsh\meoo-connect.json  ->  {"apiKey":"meoo_ak_..."}
# 3. 重载插件
# 4. 在 DSH 模型选择器选择 meoo 提供方的任一模型
```

## 未验证 / 已知边界

- 未在 DSH GUI 内实际发起一次完整 Agent 会话（本次验证走的是插件同一本地代理端口，与 pi-ai 调用路径一致）。
- Meoo 是建站 Agent，不输出 OpenAI `tool_calls`，**DSH 本地工具无法经此通道执行**。
- 若 Run 返回 `run.input_required`（需人工问答/确认），插件会取消 Run 并报错。
- 图片输入不支持（模型 `input` 声明为 `["text"]`）。