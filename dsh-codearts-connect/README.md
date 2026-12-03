# DSH CodeArts Connect

把本机已登录的**华为云码道 CodeArts** 模型接入 DeepSeek Harness（DSH）的模型选择器。

## 原理

CodeArts 桌面程序运行一个本地内核（`agent-kernel.exe`），它持有登录后的华为云凭据，并通过华为云 OpenAI 兼容网关调用模型：

```
https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions
```

该网关需要华为云 **SDK-HMAC-SHA256（AK/SK）签名**。本插件：

1. 通过 `netstat` + 探测自动发现运行中的 CodeArts 内核端口。
2. 从内核 `/v1/init` 读取登录凭据（AccessKeyId / SecretAccessKey / SecurityToken）与网关地址，从 `/api/model` 读取模型目录。
3. 在本地回环地址启动一个**签名代理**：接收 OpenAI 兼容请求，用 AK/SK 签名后转发到华为云网关，并把流式响应原样回传。
4. 通过 pi-ai 的 `openai-completions` API 把该本地代理注册为 DSH 的 `codearts` 供应商。

凭据在请求时从运行中的 CodeArts 读取并短期缓存，过期或鉴权失败时自动刷新；不需要另行登录，也不在插件中硬编码任何密钥。

## 安装

在 DSH 的「插件」面板选择「添加插件」，选择本目录 `dsh-codearts-connect`；安装后重启 DSH。

## 使用

确保 CodeArts 桌面程序处于运行状态且已登录，重启 DSH 后在模型选择器中选择 **CodeArts** 供应商下的模型即可。支持流式输出与工具调用，可作为 Agent 模型驱动 DSH 的工具循环。

## 限制

- 若 CodeArts 未运行或未登录，插件会注册一个内置兜底模型列表，请求会失败直至 CodeArts 启动并登录。
- 模型目录与上下文窗口来自 CodeArts 内核，随其更新而变化。
- 签名代理仅监听 `127.0.0.1`，凭据只在本机内存中短期缓存。

## 配额与并发

华为云 CodeArts 账号限制**最多 3 个并发流式会话**（非流式请求不占会话槽）。超出时网关返回 `TM.00001041`，插件会把该错误翻译为可读提示，而不是只回一句 `400`。

- 这 3 个槽位是**账号级**的：CodeArts 客户端自身的 AI 对话、所有正在使用 CodeArts 模型的 DSH 窗口/请求共用同一份配额。
- 请求被取消或中断时，代理会**立即中止上游请求**，避免残留会话继续占着槽位（旧版本会继续读流直到模型生成结束，导致取消后配额迟迟不释放）。
- 遇到该错误时，关闭其他正在使用 CodeArts 模型的窗口/会话，或等待进行中的回答结束再重试。

## 排障

- 报 `kernel not found; is the CodeArts desktop app running and signed in?`：本机没有发现 CodeArts 相关进程，启动并登录 CodeArts 即可。
- 报 `kernel process is running but its HTTP service is not responding`：`agent-kernel.exe` 在运行但本地 HTTP 服务已挂死（常见诱因：系统代理断连打断内核云链路）。完全退出并重启 CodeArts 桌面程序，或先在 CodeArts 的 AI 面板发一条消息把内核唤醒。
- 内核发现流程：`netstat` 枚举监听端口 → 优先并发探测 `agent-kernel.exe` / `codearts*` 进程所属端口（3 秒超时）→ 未命中再扫其余全部端口；结果短期缓存，失效后自动重扫。
- 本插件目录自带自检脚本：`node _kernel-check.mjs [模型id]`（默认 `glm-5.3`），会依次复现「内核发现 → /v1/init 取凭证 → 签名调用 chat/completions」整条链路并打印每步耗时，用于快速判断问题出在环境（CodeArts 内核）还是插件本身。脚本只用 Node 内置模块，可脱离 DSH 直接运行。
