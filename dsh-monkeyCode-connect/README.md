# DSH MonkeyCode Connect

把本机已登录的 **MonkeyCode（长亭百智）** 模型接入 DeepSeek Harness（DSH）的模型选择器。

## 原理

MonkeyCode 桌面程序使用 `ohmyagent` 作为 agent 引擎。它的模型分成两个口径：

- **MonkeyCode 官方网关** `https://proxy.monkeycode-ai.com/v1` —— 除 API Key 外，还要求请求携带 **HMAC-SHA256 请求签名**，用于校验客户端发来的提示词；
- **百智聚合** `https://ai-models.app.baizhi.cloud/api/anthropic` 与 `/api/openai/v1` —— 普通 API Key 即可。

本插件：

1. 读取本地模型配置 `%APPDATA%\com.chaitin.baizhi.monkeycode\ohmyagent\settings.json`，得到每个模型的协议类型、上游地址、API Key，以及顶层的 `signing_secret`。
2. 结合 `%APPDATA%\com.chaitin.baizhi.monkeycode\config.json` 排除当前套餐未解锁（`locked`）的模型。
3. 在本地回环地址启动一个**转发代理**：对官方网关的请求附加 `x-ohmyagent-signature: v1=<HMAC-SHA256>`（Anthropic 协议对 system 提示词签名，Responses 协议对 instructions 签名），再转发到对应上游；流式响应原样回传。
4. 用 pi-ai 注册两个供应商：**MonkeyCode**（官方网关）与 **MonkeyCode 百智**（聚合）。协议按模型自动分发到 Anthropic Messages 或 OpenAI Responses。

不需要另行登录，也不在插件中硬编码任何密钥。

## 模型可用性探测

同一份模型清单里，有些模型对当前账号/套餐是**不可用**的（网关返回 403、`模型不存在或无权访问`、`API Key 已禁用`、`Unsupported model` 等）。用官方 `ohmyagent` 直接调用这些模型同样失败，属于账号侧限制而非插件问题。

为此插件在启动后于后台逐个探测每个模型（每个 1 次极小请求），把**确认不可用**的模型从选择器中隐藏，并缓存 12 小时：

- 缓存位置：`%USERPROFILE%\.dsh\monkeycode-model-health.json`
- 只隐藏「确定性不可用」的模型；临时故障（如 `ClosedEndpoint`、限流、超时）仍保留，避免误伤
- 删除该缓存文件即可强制重新探测

## 关于 SDK 请求路径

pi-ai 的 Anthropic 客户端会向 `/v1/messages?beta=true` 发起请求（Responses 客户端走 `/v1/responses`）。插件代理按 **URL 路径** 路由而非原始 URL 字符串，因此带查询串的请求也能正确转发。

## 安装

在 DSH 的「插件」面板选择「添加插件」，选择本目录 `dsh-monkeyCode-connect`；安装后重启 DSH。

## 使用

确保 MonkeyCode 桌面程序已登录，重启 DSH 后在模型选择器中选择 **MonkeyCode** 或 **MonkeyCode 百智** 供应商下的模型即可。支持流式输出与工具调用，可作为 Agent 模型驱动 DSH 的工具循环。

## 限制与凭据

- 模型清单来自 MonkeyCode 本地配置，随其套餐与版本变化；当前套餐未解锁或账号不可用的模型不会出现在选择器里。
- 若桌面程序未登录或配置缺失，插件仍会注册供应商（模型列表为空），模型调用会返回明确错误；完成登录后重启 DSH 即可。
- API Key 与签名密钥只在内存中使用，不写入任何文件。
- 也支持通过环境变量 `MONKEYCODE_SETTINGS` 指定自定义的 `settings.json` 路径。