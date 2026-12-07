# dsh-zcode-connect · 实现

把本机已登录的 **ZCode**（GLM Coding Plan）接入 DSH。provider id `zcode`。
**驱动官方 ZCode CLI 进程**，不是手搓 HTTP。

## 1. 架构（模式 F：官方 CLI stdio NDJSON RPC）

```
DSH → pi-ai → 插件本地 HTTP 代理(127.0.0.1:随机端口)
  → NDJSON 双向 RPC(stdio)
ZCode.exe resources/glm/zcode.cjs app-server --stdio   ← 官方进程
  · 复刻桌面 Host 的 ZCODE_* 环境变量（路径/URL/版本，无密钥）
  · provider/updateAccountConfig + provider/refreshRegistry（注入本机 account providers）
  · session/create（model + reasoningLevel）
  · session/send（modelSelection）
```

## 2. 协议要点（关键，非标准 JSON-RPC）

- 自定义信封，**没有 `jsonrpc` 字段**。
- 方法：`provider/updateAccountConfig`、`provider/refreshRegistry`、`session/create`、
  `session/subscribe {sessionId, deliveryKind:"desktop-continuous"}`、
  `session/send {sessionId, content, modelSelection}`。
- **必须应答服务端→客户端请求**：
  - `session/requestRuntimePreferences`
  - `interaction/requestProviderRuntimeHeaders` → 返回
    `{headersApplied:true, requestAuth:{apiKey, apiKeyId, headers}}`

## 3. 轮次隔离（曾出 bug）

- 用 `baseline = this.events.length` 标记本轮起点；`this.busy` 串行锁；
  每轮结束 `this.events.splice(0,...)` 清空。否则第二次调用会返回上一轮缓存文本
  或报 "A prompt is already running for this session"（见 BUGFIXES #1）。

## 4. 关键文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | `AppServerClient`、本地代理、provider/adapter 注册、state 持久化 |
| `FINAL-STEPS.md` | 0–6 步调试与回归记录 |
| `VERIFICATION-2026-12-03.md` | 完整验证报告 |

- 状态：`%USERPROFILE%\.dsh\zcode-connect-state.json`（proxyPort）。
- E2E 结果：`/v1/models` 返回 5 个 GLM 模型；`chat/completions` 返回"插件成功"。

## 5. 边界

- 需 ZCode 已登录；依赖其 `app-server --stdio` 内部协议（非公开）。
- 服务端看到的是官方客户端，故无 `3012 请用官方客户端` 问题，无需伪造身份。

## 6. 验证

- 两次不同问句（111 / 222）确认轮次隔离正确。
