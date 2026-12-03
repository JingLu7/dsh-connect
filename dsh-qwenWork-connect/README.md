# DSH Qwen Work Connect

把本机已登录的**千问办公（Qwen Work）**模型接入 DeepSeek Harness（DSH）的模型选择器。

## 原理

千问办公桌面程序登录后，通过其网关签发短期 MaaS 访问密钥，再以 OpenAI 兼容协议调用模型网关：

```
POST https://gateway.qwenwork.cn/api/desktop-sessions   （用登录凭据签发访问密钥）
POST https://api9.qwenwork.cn/v1/chat/completions        （Bearer 访问密钥）
```

本插件：

1. 读取千问办公本地加密的登录凭据（`auth-v2.dat`）。该文件是 Chromium OSCrypt `v10` 格式，插件先用 Windows DPAPI 解出本机加密主密钥，再用 AES-256-GCM 解密，全程仅在本机内存中处理。
2. 用登录凭据向千问办公网关签发 MaaS 访问密钥（有效期 2 小时），插件内缓存并在到期前 5 分钟自动续签；网关返回 401 时也会立即重新签发。
3. 在本地回环地址启动一个**转发代理**，把 DSH 的 OpenAI 兼容请求转发到千问办公模型网关，流式响应原样回传。
4. 通过 pi-ai 的 `openai-completions` API 注册为 DSH 的 `qwenwork` 供应商，提供千问办公当前 14 个模型。

不需要另行登录，也不在插件中硬编码任何密钥。

## 模型

| 模型 | 上下文 | 图片输入 |
|---|---|---|
| 标准 (flash) | 1M | ✓ |
| 高级 (pro) | 1M | |
| Qwen4-Max | 1M | ✓ |
| Qwen3.8-Max / Qwen3.8-Flash | 1M | ✓ |
| Step-5 | 1M | ✓ |
| GLM-5.4 / GLM-5.3 / GLM-5.3-Flash | 1M | |
| Ling-3.1-Flash | 1M | |
| DeepSeek-V4.1-Flash / DeepSeek-V4-Pro | 1M | ✓ / |
| MiniMax-M3.1-Flash | 1M | ✓ |
| Kimi-K3.1-Pro | 1M | ✓ |

## 安装

在 DSH 的「插件」面板选择「添加插件」，选择本目录 `dsh-qwenWork-connect`；安装后重启 DSH。

## 使用

确保千问办公桌面程序已登录，重启 DSH 后在模型选择器中选择 **Qwen Work** 供应商下的模型即可。支持流式输出与工具调用，可作为 Agent 模型驱动 DSH 的工具循环。

## 限制与凭据

- 若千问办公未登录，插件仍会注册供应商，但模型调用会返回 502，并在错误里说明原因；完成登录后下一次调用自动恢复，无需重启 DSH。
- 登录凭据过期（当前登录有效期约一周）后，需在千问办公里重新登录，插件会在下次签发时自动读取新凭据。
- 也支持通过环境变量 `QWENWORK_OAUTH_TOKEN` 手动提供登录凭据，作为自动读取失败时的兜底。
- 凭据只在本地内存中缓存，不写入任何文件，也不发送到千问办公网关之外。