# connect-baidu / docs

本目录是 `E:\atomcode\.cache-work\project\connect-baidu` 下所有 **DSH connect 插件**的
开发档案。**读者是 AI agent**，不是人类新手：请按"先读索引 → 再读目标插件 → 按需查
bug 记录"的顺序取用，不要通读全部。

## 1. 这里有什么

| 路径 | 用途 |
| --- | --- |
| [`00-conventions.md`](00-conventions.md) | 文档规范、术语表、目录约定（**新写文档前必读**） |
| [`_sessions/INDEX.md`](_sessions/INDEX.md) | DSH 会话索引：哪个会话做了哪个插件、哪天、包含哪些 bug 修复 |
| `dsh-<name>-connect/` | 每个插件一个目录，内含实现 / 过程 / bug 修复三份文档 |
| `dsh-connect-workbuddy/` | 参考实现：`source/` 是官方仓库克隆（只读参考），根目录是分析文档 |

> **不入库的两项**（见仓库根 `.gitignore`）：
> - `_sessions/`：本机会话索引，含个人会话标题，仅本地保留。
> - `dsh-connect-workbuddy/source/`：`https://github.com/dingminhua/dsh-connect-workbuddy.git` 的克隆，14MB、546 文件，需要时自行 clone 到该路径。

## 2. 每个插件目录的固定结构

```
dsh-<name>-connect/
├── README.md        实现：架构、鉴权/凭据来源、数据流、关键文件、配置、边界
├── DEVELOPMENT.md   过程：时间线、关键决策、走过的弯路、里程碑、遗留
└── BUGFIXES.md      修复：现象 / 根因 / 改动 / 验证 / 相关会话与文件
```

`dsh-trae-connect/` 只有勘察结论（无可安装插件），三份文档记录"为什么没做"。
`dsh-connect-workbuddy/` 是**参考对象**，不是本项目产物。

## 3. 插件清单与状态

| 插件 | 接入对象 | 鉴权来源 | 状态 |
| --- | --- | --- | --- |
| [dsh-baidu-connect](dsh-baidu-connect/README.md) | 百度搭子 DuMate | 本地官方代理端口（`Bearer nokey`） | 可用 |
| [dsh-codearts-connect](dsh-codearts-connect/README.md) | 华为云 CodeArts | 本地 kernel `/v1/init` 下发 AK/SK | 可用 |
| [dsh-meoo-connect](dsh-meoo-connect/README.md) | 秒悟 Meoo | 官方 Open API + 用户 API Key | 可用 |
| [dsh-monkeyCode-connect](dsh-monkeyCode-connect/README.md) | MonkeyCode | 本地 settings.json 里的签名密钥 | 可用 |
| [dsh-phanthyWork-connect](dsh-phanthyWork-connect/README.md) | PhanthyWork | 官方客户端本地服务的 loopback basic-auth | 可用（合规重写版） |
| [dsh-qwenWork-connect](dsh-qwenWork-connect/README.md) | 千问办公 QwenWork | OSCrypt 解 auth-v2.dat → 官方 mint 短期 token | 可用 |
| [dsh-qwengo-connect](dsh-qwengo-connect/README.md) | 千问 Go / 千问网页 | browser-skill 驱动官方网页会话 | 可用（仅文本） |
| [dsh-zcode-connect](dsh-zcode-connect/README.md) | ZCode | 驱动官方 CLI `app-server --stdio` | 可用 |
| [dsh-trae-connect](dsh-trae-connect/README.md) | Trae CN | —（无合规接入点） | 仅勘察 |
| [dsh-connect-workbuddy](dsh-connect-workbuddy/README.md) | WorkBuddy（第三方参考） | OAuth/auth 文件 + 图灵盾 SDK 子进程 | 参考 |

## 4. agent 使用建议

- **要改某个插件** → 先读该插件 `README.md` 的"关键文件"和"边界"，再读 `BUGFIXES.md`
  避免重踩（多个 bug 是"重启后失效 / 端口变化 / 并发配额 / 图片附件"这类系统性坑）。
- **要新增同类插件** → 读 `00-conventions.md` 的"接入模式分类"，再到
  `dsh-connect-workbuddy/README.md` 看第三方成熟做法，最后挑一个架构最接近的插件抄。
- **要查历史决策** → `_sessions/INDEX.md` 给出会话 id；原始会话在
  `%USERPROFILE%\.dsh\sessions\--E-atomcode-.cache-work-project-connect-baidu--\<id>\session.v4.jsonl.zstd`。
- 本文档**不记录任何密钥、token、Cookie**；涉及凭据只写"来源与读取方式"。

## 5. 时间与版本

- 建档：2026-12-07
- 覆盖范围：2026-12-02 ~ 2026-12-07 的开发与修复会话
