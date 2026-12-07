# DSH ZCode Connect

把本机已登录的 **ZCode**（GLM Coding Plan）模型接入 DeepSeek Harness 的模型选择器。

> ✅ **状态：已端到端跑通（2026-12-03）。** 详见 [VERIFICATION-2026-12-03.md](VERIFICATION-2026-12-03.md) 与 [FINAL-STEPS.md](FINAL-STEPS.md)。
>
> 实现方式是**驱动官方 ZCode CLI 进程**，不是手搓 HTTP：
> `ZCode.exe zcode.cjs app-server --stdio` + NDJSON 双向 RPC（复刻桌面 Host 的
> 环境变量与 account config 注入），由官方进程自己向 Start Plan 端点发请求。
> 服务端看到的始终是官方客户端，不存在 `3012 请用官方客户端` 问题，也无需伪造
> 客户端身份或提取设备签名。
>
> 最终 E2E：`/v1/models` 返回 5 个 GLM 模型；一次 `chat/completions` 返回
> **"插件成功"**（单次、无重试、零错误）。

## 工作原理

ZCode 官方桌面端会 spawn 一个 `app-server --stdio` 子进程，并通过 NDJSON 双向 RPC
（自定义协议，非 JSON-RPC 2.0）驱动它发模型请求。本插件复刻这个 Host 角色：

```
DSH
  -> OpenAI 兼容 chat.completions
本地 HTTP 代理（插件，127.0.0.1 随机端口）
  -> NDJSON 双向 RPC (stdio)
ZCode.exe zcode.cjs app-server --stdio   <- 官方进程
  - 复刻桌面 Host 的 ZCODE_* 环境变量（路径/URL/版本，无密钥）
  - provider/updateAccountConfig + refreshRegistry（注入本机 10 个 account providers）
  - session/create（带 model + reasoningLevel）
  - session/send（带 modelSelection）
  - 应答 server->client 请求（runtimePreferences / providerRuntimeHeaders 等，
      其中从本地 enc:v2 凭据库解出会话 JWT 作为模型凭据）
  -> 官方进程自己 HTTPS POST
https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages
  <- turn.completed 里的 assistant 文本 -> 代理转回 SSE/JSON 分片
```

- **启动零网络**：只开本地监听、读本地内置模型目录；第一次真实请求才 spawn app-server。
- **单次请求、不自动重试**：失败原样上报；不轮询、不并发刷。
- **无伪造**：不拼客户端请求头、不提取设备签名、不伪装身份——请求由官方 CLI 自己发。
- 凭据仅在本地读取（AES-256-GCM，密钥来自 Windows 凭据管理器），从不打印/写文件。

## 前置条件

- ZCode 4.1.2 已安装、已登录、且完成过一次模型配置。
- Windows（凭据解密用 `CredReadW`）、Node 22+。
- 本机存在 `%USERPROFILE%\.zcode\v2\runtime\provider\**\zcode-builtin.json`。

## 配置

写入 `%USERPROFILE%\.dsh\zcode-connect.json`（可选）：

```json
{
  "zcodeExe": "E:\\llm-agent\\zcode\\ZCode.exe",
  "zcodeCjs": "E:\\llm-agent\\zcode\\resources\\glm\\zcode.cjs",
  "model": "GLM-5.4",
  "providerId": "account:bigmodel-start-plan",
  "reasoningLevel": "low"
}
```

所有字段均有默认值（ZCode 4.1.2 安装路径 + Start Plan + GLM-5.4）。
代理端口记录在 `%USERPROFILE%\.dsh\zcode-connect-state.json`。

## 模型目录

优先从 ZCode 本地内置目录 `runtime/provider/**/zcode-builtin.json` 读取（不硬编码），
失败时回退到 2 个常见 GLM 模型（GLM-5.4 / GLM-5.3-Flash）。实测列出 5 个模型。

## 已知限制与风险

- **合规**：GLM Coding Plan 文档限定套餐在官方列出的工具中使用。本插件不伪造客户端，
  而是驱动 ZCode 自己的官方进程发请求；但 DSH 作为外部编排器是否属于允许工具，
  仍建议向厂商确认。
- **工具调用**：当前实现把 DSH 对话压平成一条文本 `content`，经 `session/send` 发送，
  **不映射 DSH 本地工具调用**；ZCode 侧可调用它自己的工具，但结果以文本形式返回。
- **会话**：插件持有单个长驻 app-server 会话，每次 DSH 回合 `session/send` 一句；
  多轮上下文由服务端会话维护，不逐条重发历史（与 meoo 插件不同）。
- 需要 ZCode 保持登录；登录过期后需在 ZCode 内重新登录（插件不会刷新 OAuth）。

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | 插件主体：app-server stdio 客户端、Host 环境/账号注入、本地 OpenAI 兼容代理、pi-ai Provider |
| `cordis.patch.yml` | 向 profile 注入一行插件注册（不改默认模型） |
| `locale/{zh,en}.json` | 插件标题与说明 |
| `icon.svg` | 图标 |
| `VERIFICATION-2026-12-03.md` | 完整验证记录（手搓 HTTP 与路线乙全部实验） |
| `FINAL-STEPS.md` | 最后一步逐步拍板记录（对照官方客户端 → 读进程环境 → 打通 → E2E） |
