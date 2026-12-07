# DSH Qwen Go Connect

把本机已登录的**千问网页客户端**接入 DeepSeek Harness 的模型选择器。

## 它是怎么做的（重要）

千问 Go 的模型请求（`chat2-api.qianwen.com` 以及原生 agent 的 `wsg.sign`）都在官方客户端内部签名。
直接手搓 HTTP 会被拒：`code:10001 msg:"ut"`、`B0001 系统执行出错`。

所以本插件**不直接连千问 API**，而是通过 **browser-skill（`bsk`）驱动你已登录的
https://www.qianwen.com/ 页面**：切到对应 tab（快速 / 千问Go!）、把提示词写进页面编辑器、
点发送、把页面上的回答读回来。**签名和请求都由官方页面自己完成，插件不伪造任何东西。**

```
DSH → 本地 OpenAI 兼容代理(插件) → bsk CLI → 你的 Chrome 里的 qianwen.com 页面
                                              ↳ 官方前端自己签名、自己发请求
```

提供两个模型：
| DSH 模型 ID | 对应网页 tab |
| --- | --- |
| `fast` | 快速（聊天） |
| `qwengo` | 千问Go!（个人助理 / agent） |

## ⚠️ 边界（请务必先读）

1. **只支持文本对话，不能用 DSH 的本地工具。**
   千问网页返回的是最终文本，不会产生 OpenAI `tool_calls`。因此 DSH 的文件读写、
   命令执行、检索等本地工具**都不可用**。
2. **能回答"当前工作目录"这类问题，但不是因为模型调用了工具。**
   插件开启了 `injectHostContext`，会把 DSH 宿主进程的 `process.cwd()`、OS、时间
   作为一段"本机环境"文本拼进提示词。模型只是**复述我们给它的信息**，它并没有、
   也不能真的访问你的文件系统。
   - 实测：问"我当前的工作目录是哪里" → 回复即注入的 `C:\Users\23230\.dsh\profiles\desktop`。
   - 关掉 `injectHostContext` 后，它就只能回答"不知道"。
3. **依赖你的浏览器与登录态。** 需要 Chrome 已安装并登录 qianwen.com，
   且 `bsk` daemon 正在运行、扩展已连接。任一缺失，插件会给出明确错误。
4. **一轮一次浏览器往返，串行执行。** 单次通常 15–30 秒，远慢于原生 API。
5. **上下文由网页端维护。** 默认 `newConversationPerTurn=false`：只把最新的用户消息
   发进**同一个网页会话**，多轮上下文由千问网页自己保存（不再重发完整历史）。
   若设为 `true`，则每轮先点"新对话"，并把 DSH 的完整对话压平成一条消息发送。
6. **页面 UI 变化可能导致失效。** 依赖页面里的 `data-slate-editor` 输入框、
   `发送消息`/`发送任务` 按钮、"快速"/"千问Go!" tab、答案容器
   `[class*="message-select-wrapper-answer"]`；千问改版时需同步更新选择器。

## 配置

写入 `%USERPROFILE%\.dsh\qwengo-connect.json`（可选）：

```json
{
  "mode": "fast",
  "newConversationPerTurn": false,
  "injectHostContext": true,
  "answerTimeoutMs": 180000
}
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `bskPath` | `bsk` | bsk CLI 路径 |
| `url` | `https://www.qianwen.com/` | 千问网页入口 |
| `scope` | `qwengo-connect` | bsk 会话作用域 |
| `mode` | `fast` | 默认模型对应的网页 tab |
| `newConversationPerTurn` | `false` | 每轮是否新开网页对话 |
| `injectHostContext` | `true` | 是否注入 cwd/OS/时间上下文 |
| `answerTimeoutMs` | `180000` | 等待回答超时 |

代理端口记录在 `%USERPROFILE%\.dsh\qwengo-connect-state.json`。

## 前置条件

- Chrome + browser-skill 扩展已连接（`bsk browsers` 能看到实例）。
- 已在 Chrome 登录 https://www.qianwen.com/。
- `bsk` 在 PATH 中（或配置 `bskPath`）。

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | 插件主体：bsk 驱动、Slate 编辑器写入、答案读取、OpenAI 兼容代理、pi-ai Provider |
| `cordis.patch.yml` | 向 profile 注入一行插件注册 |
| `locale/{zh,en}.json` | 插件标题与说明 |
| `icon.svg` | 图标 |
| `DUAL-TRACK.md` / `COMPARISON.md` | 两条路线的调研与对照分析 |
| `SNIFF-LOG.md` / `SIGN-REVERSE.md` | 抓包与签名逆向记录 |
