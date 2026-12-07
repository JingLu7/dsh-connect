# dsh-zcode-connect · 开发过程

## 时间线

| 时间 | 事件 |
| --- | --- |
| 2026-12-03 08:59 | 用户："根据已有经验继续单点尝试，试试 startplan，看能不能打通 dsh 和 zcode" |
| 2026-12-03 | 逆向 ZCode 桌面 Host：`app-server --stdio` + NDJSON RPC；复刻 `ZCODE_*` 环境与 account config |
| 2026-12-03 | 首次 RPC 打通 session/create + session/send |
| 2026-12-03 | 发现两次调用串轮次（BUGFIXES #1）→ 修 baseline/busy/splice |
| 2026-12-03 | E2E 通过（5 个 GLM 模型，"插件成功"），写 VERIFICATION 报告 |

## 关键决策

1. **驱动官方进程而非手搓 HTTP**：ZCode 服务端会拒"非官方客户端"（3012），
   复刻 Host 环境 + 官方进程发请求，从根上避免伪造身份。
2. **必须应答 server→client 请求**：`requestRuntimePreferences`、
   `requestProviderRuntimeHeaders`（返回 requestAuth）——不复刻就会被 block。
3. **轮次隔离三重保险**：baseline 索引 + busy 锁 + 每轮 splice。

## 走过的弯路

- 起初把 RPC 当标准 JSON-RPC 2.0（带 `jsonrpc` 字段），官方进程不认；是自定义信封。
- 早期 `registerAdapter` 传了工厂函数，报 `adapter.providerInfo is not a function`；
  必须传**实例**。

## 遗留

- 依赖 ZCode 内部协议，客户端升级可能变。
