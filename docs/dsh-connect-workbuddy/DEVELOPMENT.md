# dsh-connect-workbuddy · 与本项目的关系（过程说明）

## 为什么这里有一份源码

本项目（connect-baidu 下所有 `dsh-*-connect`）的起点，就是"仿照 workbuddy 做同类插件"。
为了给后续 agent 一个可随时查阅的**权威实现样本**，把官方仓库克隆进 `source/`。

## 相关历史会话

| 会话 | 时间 | 内容 |
| --- | --- | --- |
| `session-0d584738` | 2026-12-02 08:22 | "安装工作伴侣插件"，安装 workbuddy 插件 + 配置 browser-skill |
| `session-68a65b57` | 2026-12-02 11:30 | "聊聊 dsh connect WorkBuddy 插件"：问实现原理，并思考 qoder/codearts 等能否仿照 |
| `session-2ab7013e` | 2026-12-02 05:52 | 同花顺接入过程中安装 workbuddy |
| `session-7c96a8a6` | 2026-12-02 12:43 起 | 主会话，明确"仿照 dsh-connect-workbuddy 开发 dsh-baidu-connect" |

**关键转折**：`session-68a65b57` 里用户问"它是怎么调 workbuddy 接口的？qoder/codearts
是不是也能仿照做成 dsh 插件"——这直接催生了本项目一系列 connect 插件。

## 从它学到的三条（已写进 00-conventions.md）

1. 接入模式分类（尤其模式 H：复用厂商原生 SDK）。
2. 子进程隔离加载原生模块的工程做法。
3. "不伪造厂商密码学"的合规底线。

## 维护说明

- `source/` 是**只读参考**，不要在本项目里改它。
- 需要更新时重新 `git clone`（或 `git pull`）该仓库，并在 README 记录新 HEAD。
- 本项目插件与它**无代码依赖**，仅为参考。
