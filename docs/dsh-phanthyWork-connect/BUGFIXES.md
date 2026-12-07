# dsh-phanthyWork-connect · Bug 修复记录

| # | 日期 | 现象 | 状态 |
|---|---|---|---|
| 1 | 2026-12-03 | 账号 `disabled_account`（403），厂商要求"请勿使用非官方客户端" | ✅ 已通过"合规重写"根治（旧实现整段删除） |
| 2 | 2026-12-03 | SSE 流里 `role` 字段缺失/异常 | ✅ 已修复（子代理审查记录） |

---

## #1 账号被封（disabled_account）— 架构级问题

- **会话**：`session-2323bb0b-070b-460a-9eb6-a923a35ac6f3`（2026-12-03）
- **现象**：旧原型运行后账号被禁用，返回 `disabled_account`；PhanthyWork 客服明确
  "请勿使用非官方客户端发送请求"。
- **根因**：旧原型由 **DSH 自己构造上游请求**，并复制 OAuth Bearer 与桌面客户端标识头
  （`x-app`、`session-id`、UA 等），等于**伪装成官方客户端**。这在厂商看来是"非官方客户端"。
- **修复**：**删除旧实现**，改为驱动官方客户端本地服务：
  - 上游推理请求由官方 `phanthy-codeo serve --desktop` 进程发出；
  - 插件只调用本地 session REST（`/session`、`/prompt_async`、`/message`）+ loopback basic-auth；
  - 从不读取/复制 OAuth 凭据，不伪造设备证明。
- **验证**：`bridge.mjs` 非流式/流式均通过；抽样 5 个模型真实调用 200。
- **沉淀原则**：**绝不伪造"我是官方客户端"**。宁可放弃接入（见 trae），也不越线。
- **相关文件**：`bridge.mjs`、`desktop-target.ps1`、`README.md`（边界章节）、
  `TEST-REPORT-2026-12-03.md`

## #2 SSE role 字段

- **现象**：流式回复的 SSE chunk 中 `role` 字段不正确，前端/适配器解析异常。
- **根因**：把官方本地服务的 message 事件翻译成 OpenAI SSE 时，首个 delta 未正确带
  `role:"assistant"`。
- **修复**：按 OpenAI chunk 约定补齐首包 `role`。
- **相关文件**：`index.js` / `bridge.mjs` 的 SSE 组装段。
- **备注**：该修复由子代理 `07b0f9f2` 审查时记录，`【待确认】` 是否已并入当前主干。
