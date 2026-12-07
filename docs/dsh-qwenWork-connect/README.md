# dsh-qwenWork-connect · 实现

把本机已登录的**千问办公（QwenWork / QwenWorkCN）**接入 DSH。provider id `qwenwork`。

## 1. 架构（模式 E：登录态 → 官方 mint 短期 token）

```
DSH → pi-ai → 插件本地转发代理
  → POST https://gateway.qwenwork.cn/api/desktop-sessions   （用登录凭据换 MaaS access_token + base_url）
  → POST https://api9.qwenwork.cn/v1/chat/completions        （Bearer access_token）
```

## 2. 凭据来源（全程本机内存，不落盘明文）

| 项 | 来源 / 处理 |
| --- | --- |
| 登录凭据文件 | `%APPDATA%\QwenWorkCN|qwenworkcn\auth-v2.dat` |
| 解密 | Chromium OSCrypt `v10`：`Local State` 的 `os_crypt.encrypted_key` → Windows DPAPI → AES-256-GCM（nonce 3..15，tag 末 16 字节） |
| MaaS token | `POST gateway.qwenwork.cn/api/desktop-sessions`（`X-QwenWork-*` 头 + `Bearer <session.token>`）→ 返回 `access_token` + `base_url` |
| 缓存 | 2 小时，到期前 5 分钟续签；401 立即重签；兜底 base `https://api9.qwenwork.cn` |

## 3. 关键机制

- 提供 14 个模型（标准 flash / 高级 pro / Qwen4-Max / Qwen3.8-Max / Qwen3.8-Flash 等）。
- 支持**图片输入**（`resolveImageAttachmentAccess`），但必须接 DSH durable attachment
  service（见 BUGFIXES #1）。
- `ensureMaasToken` 幂等缓存，避免每请求都换 token。

## 4. 关键文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | DPAPI/OSCrypt 解密、mint、转发代理、provider 注册 |
| `README.md` | 用户说明 + 模型表 |

## 5. 边界与限制

- 需千问办公桌面已登录；依赖其 `desktop-sessions` 签发端点（非公开 API）。
- token 有效期约 2h，插件自动续签；账号登出会使 mint 失败。
- 图片必须经 durable attachment service，否则报错（BUGFIXES #1）。

## 6. 验证

- `auth-v2.dat` 能解出 token；mint 返回 200。
- 文本：一句话对话返回正常。
- 图片：`_verify` 里的 e2e-image 脚本（蓝色图应答"蓝色"）。
