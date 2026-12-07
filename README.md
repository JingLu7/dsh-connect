# DSH Connect

把若干桌面 AI 客户端 / Agent 服务接入 [DeepSeek Harness](https://github.com/deepseek-ai)（下称 DSH）的模型选择器。

本仓库包含 9 个独立的 DSH 插件（bundle），其中 `dsh-trae-connect` 目前只是可行性勘察记录、无可安装插件。其余插件每个在 DSH 侧注册一个 **OpenAI 兼容的本地回环代理**，把 DSH 的 chat 请求转发到对应的上游，从而复用用户在本机已登录的客户端会话，无需另配模型 API Key（Meoo 除外，它使用厂商公开的 API Key）。

> **平台**：全部插件面向 **Windows + DSH 桌面版**，依赖对应厂商的桌面客户端处于运行且已登录状态（Meoo 为网页产品，无本地客户端）。

---

## 概览

| 插件目录 | 接入对象 | 上游形态 | DSH 工具链 | 关键特征 |
| --- | --- | --- | --- | --- |
| [`dsh-baidu-connect`](dsh-baidu-connect/) | 百度搭子 DuMate | 本地 OpenAI 兼容代理 | ✅ 支持 | 每次请求重读运行配置，客户端重启换端口后自动自愈 |
| [`dsh-codearts-connect`](dsh-codearts-connect/) | 华为云码道 CodeArts | 华为云网关 + SDK-HMAC-SHA256 签名 | ✅ 支持 | 自动发现本地内核、读取 AK/SK 并签名转发 |
| [`dsh-qwenWork-connect`](dsh-qwenWork-connect/) | 千问办公 Qwen Work | 网关签发 MaaS token → chat 网关 | ✅ 支持 | DPAPI/AES-GCM 解密本地登录态，token 到期前自动续签 |
| [`dsh-monkeyCode-connect`](dsh-monkeyCode-connect/) | MonkeyCode（长亭百智） | 官方网关（HMAC 签名）+ 百智聚合 | ✅ 支持 | 两套供应商，Anthropic / OpenAI Responses 双协议，后台探测模型可用性 |
| [`dsh-phanthyWork-connect`](dsh-phanthyWork-connect/) | PhanthyWork | 官方桌面客户端内部 session REST | ❌ **不可用** | 有损协议适配，仅适合短文本问答，见下文限制 |
| [`dsh-meoo-connect`](dsh-meoo-connect/) | 秒悟 Meoo | 厂商公开 Agent Open API | ❌ **不可用** | 远端 Agent Run，工具执行发生在 Meoo 云端 |
| [`dsh-qwengo-connect`](dsh-qwengo-connect/) | 千问网页客户端 | browser-skill 驱动已登录的 qianwen.com 页面 | ❌ **不可用** | 浏览器桥接，官方页面自己签名，纯文本往返 |
| [`dsh-zcode-connect`](dsh-zcode-connect/) | ZCode（GLM Coding Plan） | 驱动官方 `app-server --stdio` NDJSON RPC | ❌ **不可用** | 官方进程自发请求；对话压平文本，不映射 DSH 工具 |
| [`dsh-trae-connect`](dsh-trae-connect/) | Trae CN | —— | —— | **仅勘察报告，无可安装插件**（无合规接入点） |

"DSH 工具链"指 DSH 的 Agent 工具循环（读写文件、执行命令等）。前四个插件可作为 Agent 模型正常驱动该循环；phanthywork / meoo / qwengo / zcode 不行，详见 [已知限制](#已知限制)；trae 未实现。

---

## 共同架构

尽管上游各不相同，各插件在 DSH 侧的结构一致：

```
DSH Agent
  └─ pi-ai（openai-completions / anthropic-messages / openai-responses）
       └─ http://127.0.0.1:<随机端口>/v1/chat/completions   ← 插件本地代理
            └─ 各自的凭据解析 / 签名 / 转发 / 协议翻译
                 └─ 厂商桌面客户端的本地服务，或云端 API
```

统一约定：

- 通过 `ctx.llm.registerAdapter(...)` + `ctx.llm.registerConfigurableProviders(...)` 注册供应商；
- `cordis.patch.yml` 只往 profile 注入一行插件注册，**不改默认模型**；
- `locale/{zh,en}.json` 提供中英标题与说明，`icon.svg` 为插件图标；
- `ctx.effect` 负责关闭本地代理并释放注册；
- 代理只监听 `127.0.0.1`，凭据只在内存中缓存，不写入仓库、不打印到日志。

安装方式统一为：DSH「插件 → 添加插件 → 本地目录」，选择对应子目录后启用并重启 DSH，模型选择器里会出现该供应商分组。

---

## 各插件功能

### 1. dsh-baidu-connect — 百度搭子 DuMate

DuMate 桌面程序在本机运行一个 OpenAI 兼容代理。插件注册供应商 `baidu-dumate`，并在**每次请求时**重新读取 DuMate 的运行配置（`%APPDATA%\qianfan-desktop-app\...\config\opencode\opencode.json`）获取当前 desk-main 端口与模型缓存，再转发请求。

- **重启自愈**：DuMate 每次启动会分配新端口，因为端口是请求时动态读取的，关闭再打开 DuMate 无需重启 DSH。
- **模型目录**来自 DuMate 的 `model-cache.json`（GLM-5.4、DeepSeek-V4 Pro、ERNIE-5.5 Flash Preview、Qwen-4 Max、Kimi-K3.1 Pro 等）。
- 图片输入依赖 DSH 的持久附件服务；纯文本模型会把图片投影成文字描述。
- 未运行 / 配置缺失时返回明确 502。

### 2. dsh-codearts-connect — 华为云码道 CodeArts

CodeArts 的本地内核（`agent-kernel.exe`）持有登录后的华为云凭据。插件：

1. 用 `netstat` 枚举监听端口，优先并发探测内核进程所属端口（3 秒超时）；
2. 从内核 `/v1/init` 读取 AK/SK/SecurityToken 与网关地址，从 `/api/model` 读取模型目录；
3. 在本地启动**签名代理**：按华为云 **SDK-HMAC-SHA256** 规范签名后转发到 `snap-access.cn-north-4.myhuaweicloud.com`，流式响应原样回传；
4. 凭据短期缓存（5 分钟），401/403 时强制刷新；请求被取消会立即中止上游，避免占用配额槽位。

- 账号级限制 **最多 3 个并发流式会话**，超出返回 `TM.00001041`，插件翻译为可读提示；本地按 **最多 2 路上游并发**排队，遇配额错误指数退避重试（默认 12 次、1.5s–12s），给 CodeArts 客户端自身留出槽位。
- 自带自检脚本 `node _kernel-check.mjs [模型id]`，复现整条链路并打印每步耗时。

### 3. dsh-qwenWork-connect — 千问办公 Qwen Work

千问办公登录后通过网关签发短期 MaaS 访问密钥。插件：

1. 读取本地加密登录凭据 `auth-v2.dat`（Chromium OSCrypt `v10`）：先用 Windows **DPAPI** 解出主密钥，再用 **AES-256-GCM** 解密；
2. 向 `https://gateway.qwenwork.cn/api/desktop-sessions` 签发 access token（有效期 2 小时），到期前 5 分钟自动续签，网关 401 时立即重签；
3. 本地代理转发到 `https://api9.qwenwork.cn/v1/chat/completions`。

- 内置 14 个模型目录（1M 上下文，部分支持图片）。
- **图片输入**：通过 `resolveAttachments` / `resolveImageAccess` 接入 DSH 的持久附件服务（`ctx.attachments`），历史消息里带图片的会话切到 qwenwork 模型后也能正常续跑；附件服务缺失时会给出明确错误而非静默失败。
- 支持环境变量 `QWENWORK_OAUTH_TOKEN` 作为兜底；凭据只存在内存。
- 登录态约一周过期，需在客户端重新登录，插件下次签发时自动读取新凭据。

### 4. dsh-monkeyCode-connect — MonkeyCode（长亭百智）

MonkeyCode 桌面程序以 `ohmyagent` 为引擎，模型分两个口径，插件注册两个供应商：

| 供应商 | 上游 | 鉴权 |
| --- | --- | --- |
| `monkeycode` | `proxy.monkeycode-ai.com/v1` | API Key + `x-ohmyagent-signature: v1=<HMAC-SHA256>`（对 system / instructions 签名） |
| `monkeycode-baizhi` | `ai-models.app.baizhi.cloud` | 普通 API Key |

- 读取 `%APPDATA%\com.chaitin.baizhi.monkeycode\ohmyagent\settings.json` 获取协议类型、上游地址、Key 与 `signing_secret`，结合 `config.json` 排除套餐未解锁（`locked`）的模型。
- 按模型自动分发到 **Anthropic Messages** 或 **OpenAI Responses**；代理按 URL 路径路由，兼容 SDK 的 `?beta=true` 查询串。
- 启动后后台逐个探测模型可用性（每个一次极小请求），把确定性不可用的模型从选择器隐藏，结果缓存 12 小时（`%USERPROFILE%\.dsh\monkeycode-model-health.json`）；临时故障不隐藏。

### 5. dsh-phanthyWork-connect — PhanthyWork

> ⚠️ 该插件依赖官方桌面客户端的**内部本地 API**，不是厂商公开或承诺稳定的第三方接口；详见 [安全与合规](#安全与合规)。

由官方 `phanthy-codeo serve --desktop` 客户端执行推理，DSH 只与它在本机启动的本地服务通信：

```
pi-ai → 本地代理 → POST /session → POST /session/{id}/prompt_async
                  → GET /session/{id}/message（400ms 轮询）→ OpenAI JSON/SSE
```

- `desktop-target.ps1` 从官方进程环境变量读取 loopback basic-auth 凭据与端口；桌面重启换端口会重新发现。
- 上游推理由官方客户端发出并完成鉴权、设备证明与凭据刷新；**插件不读取 OAuth 令牌、不构造上游网关请求、不伪造客户端标识头**。
- 无自动重试；官方服务不可用返回 502 并清除缓存。
- 支持显式配置 `PHANTHY_ATTACH_URL/USERNAME/PASSWORD` 跳过自动发现。

### 6. dsh-meoo-connect — 秒悟 Meoo

Meoo 是网页产品，没有本地登录态可复用，因此走厂商**文档公开的 Agent Open API**（`https://meoo.com/open/v1`），使用用户在「设置 → API 密钥」创建的 `meoo_ak_...` Key：

| 用途 | 接口 |
| --- | --- |
| 列出 / 创建项目 | `GET /projects`、`POST /projects` |
| 模型与性能档位 | `GET /projects/{id}/agent/capabilities` |
| 启动会话 | `POST /projects/{id}/agent/runs` |
| 订阅回复事件流 | `GET /projects/{id}/agent/runs/{run_id}/events`（SSE） |

- **一次 DSH 回合 = 一次 Agent Run**，整段对话压平成一条 `message` 发送，不依赖服务端会话记忆。
- 模型目录来自 `agent/capabilities`，按三档性能展开（模型 ID 形如 `qwen3.7-plus::deep`），不硬编码。
- 不做自动重试，避免重复计费；`Idempotency-Key` 每次新消息生成新值。
- 配置写在 `%USERPROFILE%\.dsh\meoo-connect.json`（也可用 `MEOO_API_KEY` 环境变量），**该文件含密钥，已由 `.gitignore` 排除提交**。

### 7. dsh-qwengo-connect — 千问网页客户端（千问 Go）

千问网页的模型请求（`chat2-api.qianwen.com`、原生 agent 的 `wsg.sign`）都在官方客户端内部签名，手搓 HTTP 会被拒（`code:10001 msg:"ut"`、`B0001`）。因此本插件**不直连千问 API**，而是用 **browser-skill（`bsk`）驱动已登录的 qianwen.com 页面**：

```
DSH → 本地 OpenAI 兼容代理 → bsk CLI → Chrome 里的 qianwen.com 页面
                                        ↳ 官方前端自己签名、自己发请求
```

- 切 tab（快速 / 千问Go!）、写入页面 Slate 编辑器、点发送、读回答案；签名与请求全部由官方页面完成，插件不伪造。
- 模型 ID：`fast`（快速聊天）、`qwengo`（千问Go! 个人助理 / agent）。
- 配置写在 `%USERPROFILE%\.dsh\qwengo-connect.json`，可选 `mode`、`newConversationPerTurn`、`injectHostContext`、`answerTimeoutMs`。
- **纯文本、单轮浏览器往返、串行执行**，单次通常 15–30 秒；页面 UI 改版会导致选择器失效。

### 8. dsh-zcode-connect — ZCode（GLM Coding Plan）

驱动官方 ZCode CLI 进程，而非手搓 HTTP：`ZCode.exe zcode.cjs app-server --stdio` + NDJSON 双向 RPC，复刻桌面 Host 的环境变量与 account config 注入，由官方进程自己向 Start Plan 端点发请求。

- **启动零网络**：只开本地监听、读本地内置模型目录；首次真实请求才 spawn app-server。
- **单次请求、不自动重试**；请求由官方 CLI 自己发出，服务端看到的始终是官方客户端，无需伪造身份或提取设备签名。
- 凭据仅本地读取（AES-256-GCM，密钥来自 Windows 凭据管理器），不打印、不落盘。
- 模型目录来自 `%USERPROFILE%\.zcode\v2\runtime\provider\**\zcode-builtin.json`（实测 5 个 GLM 模型），失败回退 2 个常见模型。
- 配置写在 `%USERPROFILE%\.dsh\zcode-connect.json`，全部字段有默认值。
- **已知限制**：当前把 DSH 对话压平成一条文本 `content` 经 `session/send` 发送，**不映射 DSH 本地工具调用**；会话由服务端维护，不逐条重发历史。

### 9. dsh-trae-connect — Trae CN（仅勘察，无插件）

**该目录只有可行性勘察报告 `FEASIBILITY.md`，没有可安装的插件。** Trae CN 没有合规的第三方推理接入点：

- 无公开推理 API / API Key；
- 官方 CLI 2.0 仅企业旗舰版可用，本机未安装且资格未确认；
- 推理请求的 `authorization` / `x-ide-token` 由原生 DLL 内部生成且日志脱敏，本地明文配置里没有；
- 复刻需逆向原生 DLL 或伪造内部 IPC，属高风险非官方路径，**已停止**。

日后若取得企业旗舰版资格或厂商开放 API，再在此目录实现插件。

---

## 已知限制

**phantywork / meoo / qwengo / zcode 无法驱动 DSH 的工具链**，这是架构性的，不是配置问题：

- **phantywork** 把 chat 请求**有损翻译**成官方 session API：请求侧只保留文本块，`tools` 定义、图片、assistant 的 `tool_use` 全部丢弃，`tool_result` 降级成纯文本；响应侧只抽取 assistant 文本再重新封装成 OpenAI 格式。模型因此「有工具意图、无工具通道」，面对需要工具的任务只会输出意图说明（如 `I'll inspect the directory...`）而无法执行，随后在 5 分钟 `STREAM_IDLE_TIMEOUT_MS` 轮询上限处超时。它只适合**短上下文、纯文本问答**。
- **meoo** 是远端建站 Agent，不是聊天模型。工具执行发生在 Meoo 云端（其工作目录不是 DSH 的 workspace），DSH 侧拿到的只有公开回复文本，不输出 OpenAI `tool_calls`；`run.input_required` 需要人工到 Meoo Web 处理。
- **qwengo** 通过浏览器读取页面最终文本，不产生 `tool_calls`；且单轮一次浏览器往返，比原生 API 慢一个数量级。它的 `injectHostContext` 只是把 `process.cwd()`、OS、时间作为**文本**拼进提示词，模型是复述而非真的访问文件系统。
- **zcode** 把对话压平成单条 `content` 经官方 app-server 发送，DSH 本地工具不映射；ZCode 侧可调用它自己的工具，但结果以文本返回。

日常需要读写文件、执行命令的任务，请使用 **baidu / codearts / qwenwork / monkeycode** 这四个走标准 chat 协议、由 DSH 侧驱动工具循环的插件。

其余限制：各插件依赖对应桌面客户端运行且已登录；模型目录与上下文窗口来自客户端缓存，随版本变化；部分插件依赖 Windows 专有能力（DPAPI、进程环境读取、netstat / tasklist）。

---

## 安全与合规

- **凭据**：所有凭据只在运行时从本机读取并在内存中使用，仓库内**不含任何真实密钥、令牌或登录态**；测试输出均已脱敏。推送前请再次确认未把 `%USERPROFILE%\.dsh\` 下的配置文件加入版本控制。
- **合规边界**：`dsh-phanthyWork-connect` 早期原型曾自行构造上游请求、复制 OAuth Bearer 与客户端标识头，厂商客服明确要求「请勿使用非官方客户端发送请求」，期间观察到账号被禁用（`disabled_account`）。**该实现已彻底删除**。当前版本只调用官方客户端在本机启动的本地服务，由官方客户端完成全部上游鉴权。历史复盘、请求次数纠正与停止条件见 [`dsh-phanthyWork-connect/TEST-REPORT-2026-12-03.md`](dsh-phanthyWork-connect/TEST-REPORT-2026-12-03.md)。
- 官方客户端的内部本地 API 不是厂商书面许可的第三方接入点；若厂商政策或客户端实现变更，插件可能失效。届时应按官方文档调整，**不要回退到复制令牌或伪造请求头**。
- 各插件均为个人集成实验，与对应厂商无 affiliation；使用前请自行确认符合厂商服务条款。

---

## 目录结构

```
.
├── README.md                     本文件
├── .gitignore
├── dsh-baidu-connect/            百度搭子 DuMate
├── dsh-codearts-connect/         华为云码道 CodeArts
├── dsh-qwenWork-connect/         千问办公 Qwen Work
├── dsh-monkeyCode-connect/       MonkeyCode（长亭百智）
├── dsh-phanthyWork-connect/      PhanthyWork（含测试报告与端到端验证脚本）
├── dsh-meoo-connect/             秒悟 Meoo
├── dsh-qwengo-connect/           千问网页客户端（bsk 驱动，含抓包/签名逆向记录）
├── dsh-zcode-connect/            ZCode（GLM Coding Plan）
├── dsh-trae-connect/             Trae CN（仅勘察报告，无可安装插件）
├── docs/                         各插件文档归档（README / BUGFIXES / DEVELOPMENT）
└── _verify/                      开发期验证脚本（非插件，含本机绝对路径）
```

每个插件目录典型包含：`index.js`（DSH 注册与代理）、`cordis.patch.yml`、`package.json`、`locale/{zh,en}.json`、`icon.svg`、`README.md`；部分插件另带 `bridge.mjs`、发现脚本、端到端测试与实测报告。`_verify/*.mjs` 是开发期验证脚本，含硬编码的本机路径，**不是可安装插件**。

> `dsh-qwengo-connect/_mitm/`（抓包证书与私钥）、`_proxy-*.log/txt` 与 `docs/_sessions/`（本机会话标题索引）均已由 `.gitignore` 排除，不入库。

---

## 验证记录

各插件目录内保留了开发期的实测与验证文档，例如：

- `dsh-phanthyWork-connect/TEST-RESULT-2026-12-03.md`、`e2e-output.txt`、`offline-quarantine-result.json`
- `dsh-meoo-connect/VERIFICATION-2026-12-03.md`
- `dsh-baidu-connect/TEST-REPORT-2026-12-03.md`
- `dsh-codearts-connect/_kernel-check.mjs`
- `dsh-zcode-connect/VERIFICATION-2026-12-03.md`、`FINAL-STEPS.md`
- `dsh-qwengo-connect/SNIFF-LOG.md`、`SIGN-REVERSE.md`、`DUAL-TRACK.md`
- `dsh-trae-connect/FEASIBILITY.md`
- `docs/<plugin>/` 下另有各插件的 README / BUGFIXES / DEVELOPMENT 归档

这些记录用于说明协议链路与边界，其中的凭据字段均已脱敏。
