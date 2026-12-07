# dsh-qwengo-connect · 实现

把本机已登录的**千问（Qwen）网页客户端**接入 DSH。provider id `qwengo`，两个模型：
`fast`（快速）与 `qwengo`（千问Go!）。

## 1. 架构（模式 G：browser-skill 驱动官方网页会话）

```
DSH → pi-ai → 插件本地 OpenAI 兼容代理(127.0.0.1:随机端口)
  → bsk CLI（browser-skill）驱动 你 Chrome 里已登录的 www.qianwen.com
     · 切 tab（快速 / 千问Go!）
     · 往 Slate 富文本编辑器写入提示词
     · 点"发送消息"/"发送任务"
     · 读回答案容器文本
  → 千问官方前端自己完成签名（ut/kps_wg/sign_wg/_sign）与请求
```

**为什么不能直连 API**：抓包确认模型 API 是 `chat2-api.qianwen.com/api/v1/model/list`
（不是标准 `/v1/chat/completions`），且需 `ut`/`kps_wg`/`sign_wg`/`_sign` 等签名参数，
由官方前端 JS / 原生 Baxia SDK 生成。手搓请求返回 `code:10001 msg:"ut"` / `B0001`。
唯一合规路径 = 让官方网页自己发。

## 2. 关键技术点

| 点 | 做法 |
| --- | --- |
| 输入框 | Slate.js（`data-slate-editor="true"`），`fill`/按键无效；用 `bsk evaluate` 派发 `beforeinput`/`input`(insertText) 更新 React 状态 |
| 发送按钮 | 快速=`发送消息`，千问Go!=`发送任务`；从 VOM 解析 `@eN` 后 click |
| 答案提取 | `[class*="message-select-wrapper-answer"]` 最后一个的 innerText |
| 串行 | 一轮一次浏览器往返，插件内队列串行 |
| 会话 | 默认复用同一网页对话（`newConversationPerTurn=false`），只发最新用户消息 |

## 3. 边界（**核心**）

1. **只支持文本对话，不能用 DSH 本地工具。** 网页返回最终文本，不产生 `tool_calls`，
   所以 DSH 的文件/命令/检索等工具都不可用。
2. **能回答"当前工作目录"但不是调用工具**：插件把 DSH 宿主 `process.cwd()`、OS、时间
   作为"本机环境"文本注入提示词（`injectHostContext`），模型只是复述我们给的信息。
   关掉该开关它就答"不知道"。
3. 依赖 Chrome 已登录 qianwen.com + bsk daemon 运行。
4. 单轮 15–30 秒，慢于原生 API。
5. 页面改版（选择器变化）需同步更新。

## 4. 关键文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | bsk 驱动、Slate 写入、答案读取、OpenAI 代理、pi-ai Provider |
| `package.json` / `cordis.patch.yml` / `locale/*` / `icon.svg` | 插件骨架 |
| `COMPARISON.md` | 7 个成功插件实现对照 × 千问差异 |
| `DUAL-TRACK.md` | 两路（网页/原生）调研与验证配方 |
| `SNIFF-LOG.md` | 抓包过程（代理/MITM、域名发现、环境恢复） |
| `SIGN-REVERSE.md` | 签名体系逆向记录 |
| `PROGRESS.md` | 早期勘察 15 步记录 |

## 5. 配置

`%USERPROFILE%\.dsh\qwengo-connect.json`：`mode`、`newConversationPerTurn`、
`injectHostContext`、`answerTimeoutMs`、`bskPath`、`url`、`scope`。
代理端口记录在 `%USERPROFILE%\.dsh\qwengo-connect-state.json`。

## 6. 验证

- `/v1/models` → `fast`、`qwengo`。
- 文本：`只回复：E2EOK` → 回 `E2EOK`。
- 工作目录：问"当前工作目录" → 回注入的 `C:\Users\23230\.dsh\profiles\desktop`。
