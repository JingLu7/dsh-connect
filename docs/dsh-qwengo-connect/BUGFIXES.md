# dsh-qwengo-connect · Bug / 故障记录

> 说明：qwengo 是"驱动官方网页"的插件，故障多来自**页面/浏览器/代理环境**，
> 而非插件逻辑。以下区分"插件内 bug"与"开发期环境故障"。

| # | 日期 | 类别 | 现象 | 状态 |
|---|---|---|---|---|
| 1 | 2026-12-06 | 环境故障 | 抓包改系统代理后千问"网络连接错误"/"加载失败" | ✅ 已恢复（代理回 7897、卸载 CA、停代理） |
| 2 | 2026-12-06 | 环境故障 | MITM 首次失败（CONNECT 502） | ✅ 已定位：清理时误删 CA |
| 3 | 2026-12-06 | 插件 | Slate 编辑器 `fill`/按键写入 0 字，发送按钮 disabled | ✅ 已修复（evaluate + beforeinput） |
| 4 | — | 插件 | `bsk fill @e54` 报 missing target | ✅ 已规避：PowerShell 下 `@eN` 必须加引号 |

---

## #1 千问"加载失败/网络连接错误"（抓包环境故障）

- **时间**：2026-12-06 10:19、11:17、11:27（用户三次反馈）
- **原因**：为抓包把系统代理临时指向本地记录代理（拒绝转发/证书不被信任），
  Qianwen Go 启动完整性校验失败 → 无法联网/发消息。
- **处理**：每次立即恢复——`ProxyServer` 回 `127.0.0.1:7897`、`certutil -user -delstore
  Root "DSH QwenGo Capture CA"`、停止 18081 代理、清理临时证书。
- **结论**：**这是抓包过程造成的，不是插件 bug**；Qianwen Go 检测到 MITM 证书会拒绝进入对话。
- **教训**：抓包属高风险操作，需自测代理可用后再改真实流量；结束后必须完整回滚。

## #2 MITM 首次失败 CONNECT 502

- **原因**：生成 CA 后，一次清理临时文件时把 `ca.key`/`ca.crt` 一并删除，
  导致后续为每个域名签叶证书失败 → `CERT_FAIL` → 502。
- **修复**：重建 CA、自测 CONNECT 200 后再对真实应用启用。
- **教训**：CA 私钥与叶证书分开存放，清理规则只删叶证书。

## #3 Slate 编辑器写入失败

- **现象**：`bsk fill` 返回 `value_length:0`，`actual_value:""`；直接 `press` 也不进字符；
  发送按钮一直 `[disabled]`。
- **根因**：千问输入框是 **Slate.js 富文本**（`data-slate-editor="true"`），React 托管，
  直接改 DOM / 合成按键不更新 Slate 内部状态。
- **修复**：`bsk evaluate` 里 focus + 选区 + 派发
  `new InputEvent('beforeinput'/'input', {inputType:'insertText', data})`；
  之后 VOM 显示 `[filled]`，发送按钮解除 disabled。
- **验证**：快速/千问Go! 两形态均成功发出并回收答案（`A路OK` / `Go路OK`）。
- **相关文件**：`index.js`（`INSERT_JS`）

## #4 bsk 参数被 PowerShell 吞掉

- **现象**：`bsk fill @e54 ...` 报 `missing target`；`--ref @e54` 报 `a value is required`。
- **根因**：PowerShell 把 `@e54` 当 splat 运算符解析。
- **修复**：所有含 `@eN` 的参数加引号：`bsk click "@e11"`。
- **相关文件**：插件内用 `execFile` 传参不受影响（无 shell），但人工调试要加引号。
