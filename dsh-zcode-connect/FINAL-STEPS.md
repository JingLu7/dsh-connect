# 最后一步：对照官方客户端真实请求 → 完成 dsh-zcode-connect 步骤记录

时间：2026-12-03（Asia/Shanghai）。约定：逐步记录、每步/每请求先拍板、token 不打印。

前置：用户已在官方 ZCode GUI 中手动发送了一条消息（对照基线）。

## 步骤

| # | 时间 | 类型 | 动作 | 结果 |
|---|---|---|---|---|
| 0 | - | 记录 | 建立本步骤文件 | 完成 |
| 1 | 19:33 | 离线只读 | 检查官方手动消息日志：确认 11:23:39–41 官方客户端成功请求（`statusCode:200`、`responseEmpty:false`、`responseLength:3`、`finishReason:stop`）；日志不含请求头（脱敏）；`headersApplied`/`X-Zcode-Authorization` 命中均为我自己此前跑的独立 app-server（11:14/11:20），**官方 Host 不走 `requestProviderRuntimeHeaders` RPC** | 判定：官方 Host 在 app-server 进程内部注入凭据，或走 credential cipher bridge；独立进程缺此注入 |
| 2 | 19:36 | 离线只读 | 用 P/Invoke 读官方 app-server 进程（PID 48512）环境块：99 个变量，其中 19 个 `ZCODE_*`；读取非敏感值——全部为路径/URL/版本/布尔（如 `ZCODE_ENV=production`、`ZCODE_BASE_URL=https://zcode.z.ai`、`ZCODE_WINDOWS_APP_INSTALL_DIR=E:\llm-agent\zcode`），**无 token/secret 明文** | 结论：Host 通过 env 指定运行模式与本地资源路径，让 app-server 自行读本地凭据库；独立启动此前只给 3 个 env，缺 `ZCODE_ENV`/`ZCODE_RUNTIME_ENV` 等关键项 |
| 3 | 19:39 | 1 次本地运行 | 补齐 16 个官方 `ZCODE_*` env（无密钥）+ Host account 注入 + 双向 NDJSON RPC + `session/create/send`；单次、记录、不重试 | ✅ **成功**：`turn.completed`，模型回复 **"连接成功"**（outputTokens:4、modelRequestCount:1、resultType:success、failureEvents 空）。整条链路闭环 |
| 4 | 19:41 | 重写插件 + 1 次 E2E | 将 `index.js` 从「手搓 HTTP」重写为「驱动官方 app-server stdio」：本地 OpenAI 兼容代理 → `AppServerClient`（Host env + account 注入 + 双向 RPC + 单次 prompt）；重装插件后通过插件本地代理发 1 次 `chat/completions` | ✅ **端到端成功**：`/v1/models` 返回 5 个模型（GLM-5.4/5.3/5.3-Flash/5.2/…），`chat/completions` 状态码 200、3 个 SSE 分片、回复文本 **"插件成功"**、error 为 null。插件现可实际使用 |
| 5 | 19:52 | 用户反馈 + 诊断 | 用户反馈「对话只会一句插件成功」。通过插件代理连发 2 条不同问题（111 / 222）诊断 | ❌ 复现：第 1 问 77ms 即返回旧文本「插件成功」，第 2 问报 `A prompt is already running for this session`。定位：`AppServerClient.events` 长驻不清、`terminal()` 用 `find()` 命中上一回合遗留的 `turn.completed`；且无串行锁导致第二次 `session/send` 撞上仍在跑的回合 |
| 6 | 19:53 | 修复 + 回归 | `prompt()` 加：① 回合基准下标（`baseline=this.events.length`），终态判定只扫描本回合新增事件；② `busy` 串行锁；③ 回合结束清空已消费事件；④ fallback 也只拼本回合 delta。重装插件后重跑「111 / 222」两问 | ✅ **修复确认**：第 1 问返回 **"111"**（10.5s），第 2 问返回 **"222"**（3.4s），均 200、无 error、无旧文本串扰、无并发冲突 |
