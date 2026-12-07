# 00 · 文档规范与接入模式分类

## 1. 写作约定（面向 agent 读者）

- 中文为主；代码标识符、协议名、路径保留原样。
- 每份插件文档固定三段式：**README（实现） / DEVELOPMENT（过程） / BUGFIXES（修复）**。
- 引用的文件一律写**相对插件目录的路径 + 行号区间**（如 `index.js#L120-L180`）。
- **绝不写入**：API Key、Bearer、Cookie、session ticket、设备 token、密码。
  只写"从哪里读、用什么算法解、缓存多久"。
- bug 记录必须区分 **已复现并修复** 与 **仅诊断未修复 / 已放弃**。
- 不确定的地方显式标注 `【待确认】`，不要写成确定语气。

## 2. 术语

| 术语 | 含义 |
| --- | --- |
| provider | DSH 模型选择器里的一个供应商 id（如 `baidu-dumate`、`qwengo`） |
| 本地转发代理 | 插件在 `127.0.0.1:<随机端口>` 起的 OpenAI 兼容 HTTP 服务，把 DSH 请求转上游 |
| pi-ai | `@earendil-works/pi-ai`，DSH 的模型抽象层；`createProvider` + `openai-completions` |
| PiAiAdapter | `@deepseek-ai/dsh-llm-pi-ai` 的适配器，把 provider 注册进 DSH 的 `ctx.llm` |
| 注入/mint | 用本地登录态换上游短期凭据（非用户手填 Key） |
| 宿主 | 被接入的官方桌面/网页客户端 |

## 3. 接入模式分类（最关键）

判断一个新客户端能不能接，先归到下面某类，再看该类要求的"鉴权产生面"是否存在。

| 模式 | 代表插件 | 鉴权产生面 | 适用前提 |
| --- | --- | --- | --- |
| A. 官方公开 API + 用户 Key | meoo | 厂商文档化 Open API | 有开放平台 |
| B. 本地官方代理端口 | baidu | 官方进程监听的本地端口，插件只做转发 | 客户端跑本地代理 |
| C. 本地 kernel 下发凭据 + 标准签名 | codearts | kernel `/v1/init` 给 AK/SK，插件做 HMAC | 客户端暴露 init 接口 |
| D. 明文配置里的签名密钥 | monkeyCode | settings.json 的 `signing_secret` | 密钥明文、算法标准 |
| E. 登录态 → 官方 mint | qwenWork | 本地加密 auth 文件 + 官方签发端点 | 有 desktop-session/token 类端点 |
| F. 驱动官方 CLI/进程 | zcode | 官方 `app-server --stdio` NDJSON RPC | 客户端有可复刻的 stdio 协议 |
| G. 驱动官方网页会话 | qwengo | browser-skill 驱动已登录网页，页面自己签名 | 客户端是网页/WebView |
| H. 复用厂商原生 SDK 文件 | workbuddy（参考） | 桌面安装目录里的 `.node` + SDK 公开接口 | 厂商随客户端分发可调用 SDK |
| X. 不可接（放弃） | trae；phanthy 旧原型 | 无（只有原生 DLL 内部签名） | 无任何可调用面 |

**核心原则**：从不伪造厂商密码学。能做的是"复用厂商自己交付/可刷新的鉴权面"。
逆向原生签名算法（如阿里 Baxia / 腾讯图灵盾）一律不采用。

## 4. DSH 插件骨架（所有插件共同）

```
package.json      → dsh.bundle.patch + peerDependencies
cordis.patch.yml  → insert 一行 include:<plugin-id>
locale/{zh,en}.json → 标题/说明
icon.svg
index.js          → export const inject=["llm"]; export function apply(ctx)
                     ctx.llm.registerAdapter([id], adapterInstance)   // 必须传实例
                     ctx.llm.registerConfigurableProviders([...])
                     ctx.effect(() => () => { ...cleanup... })
```

`PiAiAdapter` 需要一个 `profiles()` 返回 `Map<id, {provider, displayName, piProvider,...}>`，
以及 `auth: INERT_AUTH, resolveApiKey: async () => "local"`。

## 5. 会话原始数据位置

```
%USERPROFILE%\.dsh\sessions\--E-atomcode-.cache-work-project-connect-baidu--\<sid>\session.v4.jsonl.zstd
%USERPROFILE%\.dsh\sessions\--E-atomcode-.cache-work--\<sid>\session.v4.jsonl.zstd   （早期，工作目录是父级）
```
zstd 为**多帧拼接**；Node `zstdDecompressSync` 只读第一帧，需按魔数 `28 B5 2F FD`
切帧逐帧解压。记录类型：`user/message`、`assistant/message`、`session/title` 等，
正文在 `data` 里。
