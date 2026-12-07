# dsh-qwenWork-connect · Bug 修复记录

| # | 日期 | 现象 | 状态 |
|---|---|---|---|
| 1 | 2026-12-06 | 带图片上下文用 qwenwork 模型 → `image input requires the durable attachment service` | ✅ 已修复并验证 |

---

## #1 图片输入缺 durable attachment service

- **会话**：`session-d1ce9478-d07b-4cc7-9c1e-f1d525451fe6`（2026-12-06 11:52）
- **现象**：一个对话中切到 qwenwork 模型（上下文里有图片），回显
  `本轮运行失败 pi-ai image input requires the durable attachment service`。
  对照：新开一个会话、纯文本用 qwenwork 模型可正常交流。
- **根因**：插件没有把图片交给 DSH 的 **durable attachment service**，而是直接把图片
  塞进请求；pi-ai 在含图片时强制要求经过附件服务规范化，否则拒绝。纯文本不触发该检查，
  所以文本正常、带图失败。
- **修复**：接上 `resolveImageAttachmentAccess`（`@deepseek-ai/dsh-llm`），在
  `containsImage` 时把图片落到 durable attachment store 再交给 pi-ai。
- **验证**（强证据）：用 64×64 蓝色 PNG 跑 e2e，模型答"蓝色"——图片确实到达模型。
  文本-only 回归同样通过。
- **相关文件**：`dsh-qwenWork-connect/index.js`（图片分支）、`_verify/e2e-image.mjs`
- **附带结论**：codearts / monkeyCode / zcode 当时同样未接图片附件，属**共性潜在缺陷**；
  是否逐个补需按各自模型是否声明图片输入决定。
- **生效条件**：需重启 DSH 或重载插件。
