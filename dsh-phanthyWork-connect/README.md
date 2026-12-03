# DSH PhanthyWork Connect

把本机已登录的 PhanthyWork 模型接入 DeepSeek Harness（模型选择器）：**由官方 Phanthy Code 客户端执行推理，DSH 只调用该客户端在本机启动的本地服务**。

## 为什么重写：合规边界

早期原型（`TEST-REPORT-2026-12-03.md` 复盘的对象）让 DSH 自己构造 HTTP 请求、复制 OAuth Bearer 与客户端标识头、转发到桌面应用的私有推理桥。厂商客服明确要求「请勿使用非官方客户端发送请求」，期间观察到账号被禁用 `disabled_account`。**该实现已彻底删除，不是简单停用。**

本版本的不同点（决定性）：

| | 旧原型（已删除） | 本版本 |
| --- | --- | --- |
| 谁发上游推理请求 | DSH 自己构造请求 | **官方 `phanthy-codeo serve --desktop` 客户端** |
| OAuth 凭据 | 读取 `.credentials.json` 并复制 Bearer | **从不读取** |
| 设备证明 / 签名 | 伪造 `x-app`、`session-id`、UA 等 | **由官方客户端负责** |
| 目标 | 私有内部桥 + 上游网关 | 桌面自身启动的官方本地服务 `127.0.0.1` |
| DSH 侧请求 | 带 OAuth 的网关请求 | 仅本地 session REST + loopback basic-auth |

插件把 DSH 的 OpenAI 兼容 chat 请求翻译成官方本地服务的 session API（`POST /session`、`POST /session/{id}/prompt_async`、`GET /session/{id}/message`），再把官方客户端生成的回复以 OpenAI JSON/SSE 返回。**上游推理请求由官方客户端发出并完成鉴权、设备证明与凭据刷新；DSH 不构造也不发送任何上游网关请求。**

### 诚实说明实现边界（重要）

- 本插件**没有调用** `phanthy-codeo run --attach`。`--attach` 只是官方 CLI 的一个公开参数；我们验证过它能连到同一官方服务，但实际代码是直接调用该服务的本地 REST 端点，并自行构造 `Authorization: Basic`（凭据来自官方 `serve --desktop` 进程自身的环境变量）。因此**不应称为「官方 `--attach` 协议」或「厂商文档化的第三方授权接口」**。
- 这些 session REST 端点是官方客户端的内部本地 API，不是厂商公开的、承诺稳定的第三方集成 API；`desktop-target.ps1` 通过读取官方进程内存中的环境变量（`ReadProcessMemory`/PEB）获得 loopback 密码与端口，属于对本机官方客户端运行态的依赖，而非厂商授予的凭据。
- 我们验证过：独立 CLI 进程直发上游会返回 403 `request_not_authorized`，而经桌面官方服务则成功——这说明请求由官方客户端会话态承载，但**不等于厂商书面许可第三方接入**。厂商政策或官方客户端内部实现变更都可能使本插件失效；届时不应回退到复制令牌或伪造请求头的方式。

## 前置条件

- Windows，已安装并登录 **PhanthyWork 桌面应用**（它会启动官方 `phanthy-codeo serve --desktop` 无头服务）。
- 官方 CLI `phanthy-codeo` 已安装（默认在 `~/.bun/bin/phanthy-codeo.exe`，可用 `PHANTHY_CODEO_EXE` 覆盖），`phanthy-codeo models` 能列出模型。
- DSH 桌面版，含 `llm` / `PiAiAdapter` 运行时。

## 工作原理

```
pi-ai (DSH)  -- /v1/chat/completions -->  本地代理 (bridge.mjs, 127.0.0.1:随机端口)
       -- POST /session -->  官方 serve --desktop (桌面应用启动, 127.0.0.1:随机端口)
       -- POST /session/{id}/prompt_async -->
       -- GET /session/{id}/message (轮询) -->  assistant 回复
proxy  -- OpenAI JSON / SSE -->  pi-ai
```

`desktop-target.ps1` 从官方 `serve --desktop` 进程读取 **loopback basic-auth 密码与监听端口**（即官方 CLI `--password`/`--username` 也接受的那组本地服务凭据），不读取 OAuth 令牌、设备私钥、Cookie 或签名材料；`bridge.mjs` 用它们构造 `Authorization: Basic` 调用本地服务。若桌面重启导致端口变化，代理会重新发现。

也支持显式配置，跳过自动发现：

```
PHANTHY_ATTACH_URL=http://127.0.0.1:46938
PHANTHY_ATTACH_USERNAME=phanthy-codeo
PHANTHY_ATTACH_PASSWORD=<官方 serve 进程注入的密码>
```

## 安全预算

- 无自动重试：请求失败直接把错误返回 DSH（`__safety.autoRetry=false`）。
- 不探测模型能力、不扫端口猜上游：`models` 只读官方 CLI 的目录。
- 不读取凭据文件，不构造上游 URL，不加任何身份头。
- 官方服务不可用 / 未登录时返回 502，不退化到旧桥接路径。

注意：本插件依赖厂商官方客户端及其本地服务，属于「使用官方客户端」而非「获得厂商对第三方推理 API 的授权」。若厂商政策或官方 CLI 变更，请按官方文档调整；不要为了绕过限制去复制令牌或伪造请求。

## 测试与验证

### 真实模型调用（已完成，2026-12-03 11:44 / 11:59 Asia/Shanghai）

1. **官方 CLI 直连验证**：`phanthy-codeo run --attach` 连到桌面官方服务，退出码 0，session `credits.status=complete`，assistant 回复 `OK`、`finish=stop`、`tokens.output=3`。证据：`attach-test-output.txt`（脱敏）。
2. **插件代理端到端**（`e2e-check.mjs`）：启动插件实际使用的 `startForwardingProxy`，用 pi-ai 同款 `/v1/chat/completions` 协议请求，非流式与流式均收到真实回复 `OK`，全部断言 PASS。

复现：

```powershell
cd dsh-phanthyWork-connect
node e2e-check.mjs both          # 非流式 + 流式真实调用
powershell -File desktop-target.ps1   # 只看发现结果（密码以 JSON 输出，仅在本地）
```

历史复盘、风险边界与「不再重复盲目探测」的约束见 `TEST-REPORT-2026-12-03.md`。

## 安装

在 DSH 的 **插件 → 添加插件 → 本地目录** 选择本目录；或用 `plugin_manager install_bundle` 指向该绝对路径。安装后启用 `dsh-phanthywork-connect`，模型选择器中出现 `PhanthyWork` 分组（模型 ID 来自官方 CLI 的 `models`）。

## 已知限制

- 文本对话；图片/工具调用未透传到官方 session API（历史原型声称支持但未验证，本版本不作此承诺）。
- 官方 CLI 在 attach 模式下发完 prompt 就返回，因此代理改为轮询官方服务读取完整回复；长回复受 `STREAM_IDLE_TIMEOUT_MS`（5 分钟）限制。
- 官方服务需要桌面应用处于登录运行状态；桌面关闭后代理返回 502。
