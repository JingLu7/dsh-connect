# dsh-qwenWork-connect · 开发过程

## 时间线

| 时间 | 事件 |
| --- | --- |
| 2026-12-02–03（主会话） | 开发 qwenwork 插件：OSCrypt 解 `auth-v2.dat` → desktop-sessions mint → 转发 |
| 2026-12-03 | 在模型测试会话中验证 14 个模型 |
| 2026-12-06 11:52 | 会话 `d1ce9478`：图片上下文报 `image input requires durable attachment service` → 修复（BUGFIXES #1） |

## 关键决策

1. **走 mint 路线而不是直接拿 Bearer。** 千问办公的登录凭据是 Chromium OSCrypt 加密的
   `auth-v2.dat`，直接解出的是会话 token；用它向 `desktop-sessions` 换**短期 MaaS token**
   更贴合官方设计，且 401 可自动续。
2. **token 缓存 2h + 提前 5 分钟续签 + 401 立即重签**：三层保险，避免中途过期。
3. **图片走 durable attachment service**：与 baidu 同源问题，同一套 `resolveImageAttachmentAccess`。

## 走过的弯路

- 图片路径一开始没接附件服务，切模型带图就报错（BUGFIXES #1）。
- 排查时确认这是**多个插件共有的潜在缺陷**（codearts/monkeyCode/zcode 当时也未接图片
  附件），qwenwork 先修，其余按需跟进。

## 遗留

- `【待确认】` 是否支持工具调用（Anthropic/OpenAI 工具循环）——README 未声明。
