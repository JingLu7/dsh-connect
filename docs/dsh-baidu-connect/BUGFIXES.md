# dsh-baidu-connect · Bug 修复记录

| # | 日期 | 现象 | 状态 |
|---|---|---|---|
| 1 | 2026-12-03 | 上下文含图片 + 切到不支持图片的模型 → 本轮运行失败 | ✅ 已修复并验证 |
| 2 | 2026-12-02 | 百度搭子关闭后再打开，模型调用仍然失败 | ✅ 已修复 |

---

## #1 图片输入报错（pi-ai image / 上下文注入）

- **会话**：`session-fea852b8-74a1-455a-9554-e8eda96bb5a6`（2026-12-03 06:49）
- **现象**：会话里"已注入上下文"，把模型从 `deepseek-v41-flash` 切到 `glm-53-flash`
  后，本轮运行失败，报与 image / attachment 相关的错误。
- **根因**：上下文里有图片，但该请求没有把图片交给 DSH 的 **durable attachment
  service** 处理；切到不支持的模型时也没有做投影，导致请求构造失败。属于插件没有
  接上 DSH 的图片附件链路，而不是 DuMate 拒绝。
- **修复**：
  - 引入 `resolveImageAttachmentAccess`（来自 `@deepseek-ai/dsh-llm`）与
    `IMAGE_BUDGETS`，在 `containsImage` 时才调用附件服务把图片规范化。
  - 文本-only 路径不变（不触发附件服务，`ctx.get('fs')` 可为空也不影响）。
- **验证**：`_verify/e2e-image.mjs`
  - `before` 复现失败 → `after` 通过（模型正确答出图片颜色"红色"）→ `text` 纯文本回归通过。
  - 用 `ELECTRON_RUN_AS_NODE=1` 执行。
- **相关文件**：`dsh-baidu-connect/index.js`（图片分支）、
  `dsh-baidu-connect/TEST-REPORT-2026-12-03.md`、`_verify/e2e-image.mjs`
- **生效条件**：需重启 DSH 或重载插件。

## #2 搭子重启后端口变化导致调用失败

- **会话**：`session-7c96a8a6`（2026-12-02 14:02 段）
- **现象**：百度搭子关闭后调用平台模型失败；再次打开搭子、并重启 DSH 后**仍然**失败。
- **根因**：DuMate 每次启动分配**新的 desk-main 端口**。早期插件在启动时只读一次端口
  并缓存，导致后续请求打到旧端口。（"重开搭子仍失败"是因为端口又变了。）
- **修复**：本地代理改为**每次请求都重新解析** `opencode.json` 拿当前端口与模型缓存
  （`findDuMateConfigDir()` 按账号 hash 目录查找），彻底去掉启动时采样。
- **验证**：关闭/重开搭子后不重启 DSH，直接再调模型即恢复正常。
- **经验沉淀**：凡官方进程可能变化的量（端口、路径、token）一律"每次请求现读"。
  该原则后续复用到 codearts、monkeyCode、qwenWork。
- **相关文件**：`dsh-baidu-connect/index.js`（端口发现与转发）
