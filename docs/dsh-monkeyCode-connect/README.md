# dsh-monkeyCode-connect · 实现

把本机已登录的 **MonkeyCode（长亭百智）** 接入 DSH。提供两个 provider：
`monkeycode`（官方网关）与 `monkeycode-baizhi`（百智聚合，若配置）。

## 1. 架构（模式 D：明文配置密钥 + 标准 HMAC）

```
DSH → pi-ai → 插件本地转发代理(127.0.0.1:随机端口)
  ├─ 官方网关 https://proxy.monkeycode-ai.com/v1
  │    需要 x-ohmyagent-signature: v1=<HMAC-SHA256>（对提示词签名）
  └─ 百智聚合 https://ai-models.app.baizhi.cloud/api/{anthropic,openai/v1}
       普通 API Key 即可
```

## 2. 凭据 / 配置来源

| 项 | 来源 |
| --- | --- |
| 每模型协议/上游/Key | `%APPDATA%\com.chaitin.baizhi.monkeycode\ohmyagent\settings.json` |
| 签名密钥 `signing_secret` | 同上（顶层字段） |
| 套餐未解锁模型 | `%APPDATA%\com.chaitin.baizhi.monkeycode\config.json`（`locked`） |

## 3. 关键机制

- **签名**：Anthropic 协议对 system 提示词签名，OpenAI Responses 协议对 instructions 签名，
  产出 `x-ohmyagent-signature: v1=<hmac>`。
- **协议分发**：按模型自动走 Anthropic Messages 或 OpenAI Responses。
- **模型可用性探测**：启动后台逐模型各发 1 次极小请求，把"确定性不可用"（403 /
  模型不存在 / API Key 已禁用 / Unsupported model）的模型从选择器隐藏，缓存 12 小时于
  `%USERPROFILE%\.dsh\monkeycode-model-health.json`；临时故障不隐藏。删缓存可强制重探。
- **模型 id 前缀**：`mc:` / `bz:` 前缀避免跨 provider 的 model id 冲突。

## 4. 关键文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | 配置读取、签名、协议分发、探测、provider 注册 |
| `README.md` | 用户说明 |

## 5. 边界与限制

- 需 monkeyCode 桌面已登录；依赖其私有网关与签名约定。
- 部分模型对当前套餐不可用是**账号侧限制**，非插件 bug（探测会把它们隐藏）。
- Anthropic 路径必须保证 `system` 存在，否则网关报 `invalid ohmyagent request`（见 BUGFIXES #1）。

## 6. 验证

- 每个模型各 1 次极小请求；`< 200` 或上游业务错误按"不可用"处理。
- 关注 `monkeycode-model-health.json` 内容。
