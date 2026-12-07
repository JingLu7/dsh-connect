# 两路并行开发记录

时间：2026-12-06。用户指令：两路都开始做（A=网页/browser-skill；B=Go/agent 原生）。

## 路线 A：browser-skill 驱动千问网页（**已打通**）

### 关键发现
- 千问 Go 桌面版的"极速"模式 = 公网 www.qianwen.com 跑在 WebView。
- **网页端同时有两个 tab：`快速`(@e4) 与 `千问Go!`(@e5)** —— 网页即可覆盖两种产品形态。
- 网页已登录（账户 Qwen3092 可见）。

### 可用操作配方（实测有效）
1. `bsk open "https://www.qianwen.com/" --scope qwengo`
2. 输入框是 **Slate.js 富文本**（`data-slate-editor="true"`），`bsk fill`/`bsk press` 均无效（React 状态不更新）。
   - 正确做法：`bsk evaluate` 里 focus + 选区 + `dispatchEvent(new InputEvent('beforeinput'/'input', {inputType:'insertText', data}))`
   - 之后 VOM 显示 `textbox "...[filled]"`，发送按钮解除 disabled。
3. `bsk click "@发送按钮ref"` 发送。
4. `bsk sync` / `bsk read` 读取回复文本。

### 首次验证结果
- 问：`只回复：A路OK` → 回复：**`A路OK`**
- 会话 URL: https://www.qianwen.com/chat/15e537b4cffa4c419a11b4db2c1c0a31

### 注意事项
- daemon 默认 session-idle 5m，长任务需 `--session-idle 2h`；本 Job 无法脱离启动，
  须用 `bsk daemon start --foreground` 放到后台任务里，并 `BSK_AUTO_START=0` 避免客户端重拉。
- PowerShell 传 `@eN` 必须加引号（否则被当 splat）。
- `bsk evaluate` 需显式 `--observation <observation_id>`（每次 sync 拿新的）。

### 首次验证结果（两种形态）
| 形态 | 输入框 | 结果 |
|---|---|---|
| 快速（chat） | `data-slate-editor` #1 | 问 `只回复：A路OK` → **`A路OK`** ✅ |
| 千问Go!（agent） | `data-slate-editor`（切 tab 后可见的那个） | 问 `只回复：Go路OK` → **`Go路OK`**，`已完成工作 用时8秒` ✅ |

两形态的编辑器都用同一招（evaluate + beforeinput/input 派发 insertText）；
发送按钮：快速=`发送消息`，千问Go!=`发送任务`。

## 路线 B：Go/agent 原生

- 结论（离线逆向）：agent 的请求签名 `wsg.sign` 由 Electron 宿主原生执行
  （`runtime.invokeAsync("wsg.sign", {number: WSG_SECURE_NO, valueToSign})`），
  外部 Node 进程无 `quantumApi`，无法复刻。
- 但 **网页端"千问Go!" tab 属于路线 A 可覆盖范围**，路线 B 的原生签名不是必需。
