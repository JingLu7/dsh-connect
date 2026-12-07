# dsh-meoo-connect · 实现

把**秒悟 Meoo**（网页版产品）接入 DSH。provider id `meoo`。
**唯一走官方公开 API 的插件**，不提取任何本地凭据。

## 1. 架构（模式 A：官方 Open API + 用户 API Key）

```
DSH → pi-ai → 插件本地代理(127.0.0.1:随机端口)
  → https://meoo.com/open/v1/...（官方 Agent Open API）
     Authorization: Bearer meoo_ak_...
```

## 2. 接口映射（官方文档化）

| 用途 | 接口 |
| --- | --- |
| 列出/创建项目 | `GET /projects`、`POST /projects` |
| 模型与性能档位 | `GET /projects/{id}/agent/capabilities` |
| 启动会话 | `POST /projects/{id}/agent/runs` |
| 订阅回复流 | `GET /projects/{id}/agent/runs/{run_id}/events`（SSE） |

## 3. 关键点

- 鉴权：用户在 Meoo 开放平台自建 `meoo_ak_...` API Key，插件读取配置后使用。
- 把官方 `agent/runs` + SSE `events` 适配成 OpenAI `chat.completions` 流。
- Meoo 是网页版，无本地客户端可复用，因此**必须用官方 API Key**，不能像桌面插件那样读登录态。

## 4. 关键文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | 官方 API 调用 + 事件流适配 + provider 注册 |
| `README.md` | 用户说明与接口表 |

## 5. 边界与限制

- 需要用户在 Meoo 开放平台申请 API Key 并填入配置（`~/.dsh/meoo-connect.json`）。
- 受 Meoo 官方 API 的速率/额度约束。
- 属官方支持接入，**无封号风险**；文档与厂商契约一致。

## 6. 验证

- 配好 Key 后 `GET /projects` 返回 200。
- 发一句话，SSE 事件流能拼出完整回复。
