# dsh-monkeyCode-connect · Bug 修复记录

| # | 日期 | 现象 | 状态 |
|---|---|---|---|
| 1 | 2026-12-03 | 只有 GPT 模型可调用，其他（Anthropic 协议）全部失败 | ✅ 已修复 |
| 2 | 2026-12-03 | 部分模型返回 403 / 模型不存在 / API Key 已禁用 | ✅ 已处理（探测隐藏） |

---

## #1 除 GPT 外所有模型调用失败

- **会话**：`session-7c96a8a6-912f-4065-89ab-0e210c874283`（2026-12-03 01:39 段）
- **现象**：重启后在 DSH 测试，只有 monkeyCode 的 GPT 模型（openai-responses）正常，
  其他 anthropic-messages 模型全部失败。
- **根因**（用 pi-ai 真实请求回放定位，两个叠加问题）：
  1. **`system` 缺失**：pi-ai 的 Anthropic 请求体依赖 DSH 传入的 system message
     （`source.kind === 'system-prompt'`）来生成 `system` 字段；合成/缺失时 body 里
     没有 `system`，网关判为 `invalid ohmyagent request` 而拒绝。而签名恰好是对 system
     文本签名，system 空 → 签名与请求不匹配。
  2. **路由失败**：pi-ai 请求 URL 是 `/v1/messages?beta=true`，早期按整串 url 匹配
     失败；改为按 pathname 匹配。
- **修复**：
  - 代理在 Anthropic 分支：若 `system` 为空则注入默认 system 并重新序列化再签名；
  - 路由改按 pathname（`/v1/messages`）。
- **验证**：`deepseek-flash` 经 pi-ai 端到端返回 `PIAI_E2E_OK`；`glm-5.1` 正常；
  `?beta=true` 能正确路由。
- **相关文件**：`index.js`（anthropic 分支 system 归一化 + 签名、pathname 路由）

## #2 部分模型 403 / 不存在 / Key 禁用

- **现象**：`glm-5` → 403 Forbidden；`kimi-k2.6` → `模型不存在或无权访问`；
  `minimax-m3` → `API Key 已禁用`；而 `deepseek-flash`、`glm-5.1` 正常。
- **根因**：这些模型对**当前账号/套餐**确实不可用（用官方 `ohmyagent.exe` 复现同样失败），
  属账号侧限制，不是插件 bug。不同模型返回的错误文案还不一致。
- **修复**：启动后台逐模型探测（每个 1 次极小请求），把**确定性不可用**的模型从选择器
  隐藏，缓存 12h（`~/.dsh/monkeycode-model-health.json`）；临时故障不隐藏。
- **验证**：隐藏后选择器不再出现不可用模型；删缓存可重探。
- **相关文件**：`index.js`（probe）、`README.md`（探测说明）
