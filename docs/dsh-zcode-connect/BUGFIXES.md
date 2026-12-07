# dsh-zcode-connect · Bug 修复记录

| # | 日期 | 现象 | 状态 |
|---|---|---|---|
| 1 | 2026-12-03 | 每次调用都返回上一轮缓存文本；第二次调用报 "A prompt is already running for this session" | ✅ 已修复并回归 |
| 2 | 2026-12-03 | `adapter.providerInfo is not a function` | ✅ 已修复（传实例） |

---

## #1 轮次串台 / 重复返回旧结果

- **现象**：每次 chat 都返回同一条旧回复（如"插件成功"，77ms 秒回）；紧接着第二次调用
  报 `A prompt is already running for this session`。
- **根因**：`AppServerClient` 把官方进程推送的事件累积在 `this.events` 里；一次调用返回后
  未清理，下次调用的读取窗口包含上一轮事件 → 直接把旧 assistant 文本当成本轮结果返回；
  同时上一轮的 turn 尚未真正结束 → 冲突报错。
- **修复**（三重）：
  1. 每次 `prompt()` 前记 `baseline = this.events.length`，只读 baseline 之后的事件；
  2. `this.busy` 串行锁，保证同一时刻只有一个 turn；
  3. 每轮结束 `this.events.splice(0, this.events.length)` 清空。
- **验证**：连续两次不同问句（"111"、"222"）分别返回正确内容，无串台、无冲突报错。
- **相关文件**：`index.js`（`AppServerClient.prompt`）、`FINAL-STEPS.md`

## #2 registerAdapter 传工厂函数报错

- **现象**：`adapter.providerInfo is not a function`。
- **根因**：`ctx.llm.registerAdapter([id], factory)` 传了工厂函数，DSH 期望适配器**实例**。
- **修复**：改为传 `buildAdapter(...)` 的实例。
- **相关文件**：`index.js`（apply 中的 registerAdapter）
