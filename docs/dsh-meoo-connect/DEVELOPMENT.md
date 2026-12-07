# dsh-meoo-connect · 开发过程

## 时间线

| 时间 | 事件 |
| --- | --- |
| 2026-12-03 03:27 | 用户提出：看 https://meoo.com/ 和 https://docs.meoo.com/open/api，做 dsh-meoo-connect（网页版，要自己找接口/探索框架） |
| 同日 | 读官方文档 → 确认 `meoo_ak_` API Key + `/open/v1` 契约 → 实现 runs + SSE 适配 |
| 2026-12-03 | 会话 `d87cc035`（Git 初始化与文档）中补充 README |
| 2026-12-03 | 有独立验证报告 `VERIFICATION-2026-12-03.md` |

## 关键决策

1. **不走本地凭据路线**。Meoo 是纯网页产品，没有桌面客户端可复用；既然厂商有公开
   Agent Open API，就用官方 Key——这是所有插件里唯一"完全官方"的接入。
2. **适配 SSE 事件流**：Meoo 的回复是 `agent/runs/{id}/events` SSE，需要翻译成
   OpenAI chat.completion chunk。
3. **显式声明"不涉及私有接口/客户端伪装/凭据提取"**，把合规边界写进 README。

## 走过的弯路

- 起初想套桌面插件框架（读登录态），发现 Meoo 无本地客户端，改走纯官方 API。

## 遗留

- `【待确认】` 工具调用（tools）是否在 Meoo agent 侧支持；当前以文本对话为主。
