# dsh-connect-workbuddy · 实现分析（参考对象）

> **这是参考实现，不是本项目产物。** `source/` 是官方仓库克隆：
> https://github.com/dingminhua/dsh-connect-workbuddy （MIT，作者 LaoDing）
> 克隆 HEAD：`41efc69`（2026-12-06，"feat(video): 视频工具接上参考素材与尾帧"）。
>
> 本项目所有 connect 插件都以它为蓝本。**读它比读任何文档都快。**

## 1. 它解决的核心问题（与本项目最大启示）

WorkBuddy 网关除了 `Bearer accessToken`，还要求一枚**设备 token**（`X-Device-Token`），
由腾讯**图灵盾（Turing Shield）**原生 SDK 生成。第三方要接入，通常只能逆向——但它**不逆向**：

> 发现本机桌面端安装目录里的 `resources\app.asar.unpacked\native\turing-sdk\
> {turing_sdk.node, TuringShieldSDK.dll}`，在**隔离子进程**里加载**厂商自己的 SDK**，
> 调其公开 N-API：`configure(channelId, productName, productVersion, keychainStorageEnabled)`
> + `fetchDeviceToken({...})`，拿到**真实设备 token**。

**结论**：面对原生反欺诈 SDK，正确做法是"复用厂商交付的可调用 SDK 文件"（模式 H），
而不是逆向算法。千问 Go（Baxia）没有这种可调用文件，所以只能走网页（模式 G）。

## 2. 架构要点

| 层 | 说明 |
| --- | --- |
| provider | `workbuddy`（国内）/ `workbuddy-global`（国际），双栈隔离 |
| 网关 | CN `https://copilot.tencent.com`（可改 `cnBase`，限 CN 品牌域）；国际 `workbuddy.ai` / `codebuddy.ai` |
| 凭据 | ① 扫描桌面端 auth 文件 ② 自有 OAuth（`/v2/plugin`）→ 统一凭据库（每区一个 jsonl，at-rest 加密） |
| 请求头 | `Authorization: Bearer` + 会话三件套 `X-Conversation-ID/-Request-ID/-Message-ID` |
| 设备头 | `X-Device-Token`（来自 turing-sdk 子进程，TTL 自动刷新；取不到则降级不发） |
| 本地代理 | loopback 强制 Bearer + 本机回环校验，`/v1/chat/completions` |

## 3. 工程细节（值得照抄）

- **子进程隔离加载原生模块**，三条理由：失败范围可控、无 cancel 可杀、SDK 会探测宿主环境。
- **看门狗双层超时**（子进程 + 父进程），stdout 单行 JSON，退出码 0/1/2/3 分类。
- **token/密钥绝不落日志**；发布前 `scripts/check-pii.mjs` 门禁。
- **设备身份分档**：Real（真 SDK）/ Virtual（本地盐派生）互斥，缺 SDK 显式降级。
- **会话亲和**：`stableConversationId`（请求前缀派生）/ `sessionConversationId`（宿主 sessionId 派生，域隔离 SHA-256）。

## 4. 源码结构（`source/`）

| 路径 | 说明 |
| --- | --- |
| `src/index.ts` | 插件入口（314KB，最大） |
| `src/adapter.ts` / `src/shim.ts` | pi-ai 适配器 / loopback shim |
| `src/auth.ts` | 凭据发现、OAuth、刷新 |
| `src/upstream.ts` | 上游客户端（370KB） |
| `src/turing-sdk.ts` + `native/turing-sdk/worker.cjs` | 图灵盾子进程 |
| `src/device-*.ts` | 设备身份/分档/盐 |
| `src/client/**` | 设置面板 UI（React） |
| `src/cli-bridge/**` | CodeBuddy CLI 桥接 |
| `docs/**` | 官方设计文档（含 WINDOWS.md、ROUTE-B-SESSION-ID.md 等） |

## 5. 风险提示（原仓库自带）

> WorkBuddy 已开始限制非官方客户端请求，上游收紧则插件可能失效；作者明确"正常调用、
> 正常扣费不代表获得官方授权"，使用者自担账号风险。

## 6. 何时来看它

- 要接入一个"有原生反欺诈 SDK"的客户端 → 看 `src/turing-sdk.ts` + `native/turing-sdk/`。
- 要做账号池/多账号切换 → 看 `src/account-pool*.ts`。
- 要做设置面板/进度 UI → 看 `src/client/`。
