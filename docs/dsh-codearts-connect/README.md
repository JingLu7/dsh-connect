# dsh-codearts-connect · 实现

把本机已登录的**华为云码道 CodeArts**接入 DSH。provider id `codearts`。

## 1. 架构（模式 C：本地 kernel 下发凭据 + 标准 HMAC 签名）

```
CodeArts 桌面 → agent-kernel.exe（持登录态）→ 暴露本地 HTTP
DSH → pi-ai → 插件本地签名代理(127.0.0.1:随机端口)
     → 用 AK/SK 做 SDK-HMAC-SHA256 签名
     → https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions
```

## 2. 凭据来源（全部来自官方 kernel，不硬编码）

| 项 | 来源 |
| --- | --- |
| kernel 端口 | `netstat` + 探测自动发现 |
| AK / SK / SecurityToken | kernel `GET /v1/init`（登录后下发） |
| 模型目录 | kernel `GET /api/model` |
| 网关地址 | `/v1/init` 返回 |

凭据**请求时读取并短期缓存**，过期或鉴权失败自动刷新。

## 3. 关键机制

- **并发保底**：CodeArts 账号级配额是 **3 个在途流式请求**；插件把上游并发限到 2 路，
  超出排队，并做配额退避重试（`TM.00001041` 并发上限时等待重试而非直接失败）。
- **kernel check**：`kernel-check.mjs`（插件内）用于探测 kernel 是否在跑/已登录；
  失败时返回明确 502 文案 `CodeArts kernel not found; is the CodeArts desktop app
  running and signed in?`。
- 支持流式输出与**工具调用**，可作为 Agent 模型驱动 DSH 工具循环。

## 4. 关键文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | kernel 发现、签名代理、配额限流、provider 注册 |
| `kernel-check.mjs` | 内核可用性探测（已移入插件目录，不再外置） |
| `README.md` | 用户说明 |

## 5. 边界与限制

- 必须 CodeArts 桌面在运行且已登录。
- 账号级 3 并发硬上限——多开 DSH 窗口同时生成会互相抢槽（见 BUGFIXES #3）。
- 依赖 kernel 内部 `/v1/init`、`/api/model`，非公开稳定 API。

## 6. 验证

- 直连与代理各发一次短请求，看 200 + 正常回复。
- 并发实验：静默后 3 路并发应全 200；4 路应有 1 路 400 `TM.00001041`。
