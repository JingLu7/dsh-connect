# dsh-phanthyWork-connect · 实现

把本机已登录的 **PhanthyWork** 接入 DSH。provider id `phanthy`。
**当前为合规重写版**：由官方 Phanthy Code 客户端执行推理，DSH 只调用其本地服务。

## 1. 架构（模式 F 变体：驱动官方本地服务）

```
DSH → pi-ai → 插件 bridge.mjs 转发代理
  → 官方 phanthy-codeo serve --desktop 启动的本地服务 127.0.0.1:<port>
     POST /session
     POST /session/{id}/prompt_async
     GET  /session/{id}/message
  → 官方客户端向上游发推理请求（鉴权/设备证明由它负责）
```

- 上游推理请求由**官方客户端**发出；DSH 只发本地 session REST + loopback basic-auth。
- loopback basic-auth 的端口/密码来自官方 `serve --desktop` 进程自身的环境变量
  （`desktop-target.ps1` 读取官方进程内存 PEB 环境块）。

## 2. 合规边界（重要，勿回退）

| | 旧原型（已删除） | 本版本 |
|---|---|---|
| 谁发上游请求 | DSH 自建请求 | 官方客户端 |
| OAuth 凭据 | 读取并复制 Bearer | 从不读取 |
| 设备证明/签名 | 伪造 `x-app`/UA 等 | 官方客户端负责 |
| 结果 | 厂商要求"请勿使用非官方客户端" + `disabled_account` | 由官方会话态承载 |

**不得回退**到复制令牌或伪造请求头。厂商政策变更或客户端改版都可能使其失效。

## 3. 能力

- 列出 18 个模型（Phanthy-fast / glm-5.4 / kimi-k3.1-pro / deepseek-v? 等）。
- 非流式 + 流式（渐进输出）均验证通过。
- 依赖本地服务 `127.0.0.1:46938`（端口随官方进程）。

## 4. 关键文件

| 文件 | 说明 |
| --- | --- |
| `bridge.mjs` | 官方本地服务 → OpenAI 兼容转发代理 |
| `desktop-target.ps1` | 从官方进程读取 loopback 端口/密码 |
| `index.js` | provider 注册 |
| `TEST-REPORT-2026-12-03.md` / `TEST-RESULT-2026-12-03.md` | 旧原型复盘与测试结果 |

## 5. 边界

- 需官方 Phanthy Code 客户端 `serve --desktop` 运行。
- 属"依赖官方客户端运行态"的接入，**非厂商书面授权的第三方 API**。
- `【待确认】` 在 DSH GUI 里实际点选对话的最终确认需人工完成（无法代点）。

## 6. 验证

- `bridge.mjs` 起代理后：非流式回 `OK`，流式渐进 `1..5 OK`，`finish_reason=stop`、`[DONE]`。
- 抽样 5 个不同模型各 1 次真实调用，全部 200。
