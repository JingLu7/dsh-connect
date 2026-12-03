# DSH Baidu DuMate Connect

把本机已登录的**百度搭子（DuMate）**模型接入 DeepSeek Harness（DSH）的模型选择器。

## 原理

百度搭子桌面程序在本机运行一个 OpenAI 兼容代理：

```
http://127.0.0.1:<desk-main-port>/api/qianfanproxy/v1/chat/completions
```

本插件：

1. 在 DSH 侧注册一个地址固定的**本地转发代理**供应商 `baidu-dumate`。
2. 代理在**每次请求时**都重新从 DuMate 的运行配置（`%APPDATA%\qianfan-desktop-app\qianfan_desk_xdg\...\config\opencode\opencode.json`）读取当前的 desk-main 端口并转发。
3. 同样在每次请求时从 DuMate 的模型缓存（`model-cache.json`）读取当前可用模型列表（如 GLM-5.4、DeepSeek-V4 Pro、ERNIE-5.5 Flash Preview、Qwen-4 Max、Kimi-K3.1 Pro 等）。
4. 通过 pi-ai 的 `openai-completions` API 把本地代理注册为 DSH 的 `baidu-dumate` 供应商。

不需要另外的账号或 API Key；复用已登录的百度搭子桌面程序。

**关于重启自愈**：百度搭子每次启动会分配新的 desk-main 端口。由于代理总是在请求时重新读取运行配置，关闭再打开百度搭子后无需重启 DSH——下一次模型调用会自动跟随新端口恢复。

## 安装

在 DSH 的「插件」面板选择「添加插件」，选择本目录 `dsh-baidu-connect`；安装后重启 DSH。

## 使用

重启后在模型选择器中选择 **Baidu DuMate** 供应商下的模型即可。需要百度搭子桌面程序处于运行状态。

## 限制

- 若 DuMate 未运行或配置未找到，代理会返回明确的 502 提示；重新启动 DuMate 后下一次请求会自动恢复，无需重启 DSH。
- 模型元数据（上下文窗口、图片输入）来自 DuMate 缓存，随其更新而变化。
- 图片输入依赖 DSH 的持久附件服务（`@deepseek-ai/dsh-attachment-local` 提供的 `ctx.attachments`，默认组合里已启用）。插件把它交给 pi-ai 的图片转换路径，所以历史里带图片的会话可以正常续跑；该服务缺失时，凡是被声明为可看图的模型都会在发包前失败（`pi-ai image input requires the durable attachment service`）。
- 纯文本模型（如 GLM-5.3、DeepSeek-V4 Pro、ERNIE-5.5 Flash Preview）不收图片：DSH 会把图片投影成“附件 id + 尺寸”的文字后发送，模型看不到画面内容。
