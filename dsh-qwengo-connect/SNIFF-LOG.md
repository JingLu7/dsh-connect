# dsh-qwengo-connect 抓包分析步骤记录

时间：2026-12-06（Asia/Shanghai）。
用户授权：抓包分析；**可能触发风控的操作必须先经用户授权**；一次一次尝试、失败不重试。

## 步骤

| # | 时间 | 类型 | 动作 | 结果 |
|---|---|---|---|---|
| 1 | 18:10 | 准备 | 建立本记录文件 | 完成 |
| 2 | 18:10 | 离线只读 | 检查环境：非管理员（netsh trace 不可用）；Clash TUN=false；qianwen 现有连接：PID31488 直连 106.8.131.12:443（2条），PID22716 走 127.0.0.1:7897（多条） | 存在直连与代理两类流量 |
| 3 | 18:11 | 离线只读 | 反查 106.8.131.12 无 DNS 记录；解析已知域名：chat2.qianwen.com=106.11.232.46、qwen-agent-api.qianwen.com=203.119.174.210 | 直连 IP 非这些域名 |
| 4 | 18:12 | 用户授权后本地代理验证 | 起纯记录代理 127.0.0.1:18080（只记 CONNECT 目标、拒绝转发）；备份系统代理（ProxyEnable=1/7897）；临时改系统代理=18080；用户重启 Qianwen Go 并发消息 | 用户反馈"网络连接错误"——因记录代理故意返回 502，属预期；**立即恢复** |
| 5 | 18:20 | 恢复 + 分析 | 恢复系统代理=127.0.0.1:7897、停 18080（确认不再监听）。分析捕获日志：579 条 CONNECT / 49 个唯一主机。关键发现：① `qwen-agent-api.qianwen.com:443`(101次) ② **`chat2-api.qianwen.com:443`(20次)** ③ `api.qianwen.com`(14) ④ `userver.upaas.qianwen.com`(34) ⑤ `aide.qianwen.com`(8)。**之前测试的 `chat2.qianwen.com` 是错的域名** | 抓到真实 API 域名；应用重启后确实走系统代理。全程无真实模型请求（代理拒绝转发），零风控 |

## 关键发现：真实域名

- 模型/对话 API 疑似：`chat2-api.qianwen.com`（不是 `chat2.qianwen.com`）
- Agent API：`qwen-agent-api.qianwen.com`
- 另有 `api.qianwen.com` / `aide.qianwen.com` / `userver.upaas.qianwen.com`

## 待办

- [x] 系统代理已恢复 7897、18080 已停（18:20 完成）
- [x] 正确域名 `chat2-api.qianwen.com/v1/chat/completions` + no-auth → 404（单次，失败不重试）
- [x] MITM-1 离线准备（CA 2 天、代理脚本）完成
- [x] MITM-2 执行：装 CA + 起代理 + 改系统代理 18081；用户重启 Qianwen Go → 仍加载失败、发不出消息
- [x] 恢复：系统代理回 7897、CA 卸载、18081 已停（19:17 完成）
- 结果：第一次 MITM 失败真因是**清理临时文件时删掉了 ca.key/ca.crt**，导致叶证书签发失败 → 502。不是 TLS 方向问题。
- [x] 修正：重建 CA、自测通过（CONNECT 200）、MITM-2 重试（19:23）
- [x] 用户重启 Qianwen Go：第一次成功发出"你好"（未加载失败），关闭再开则加载失败
- [x] 抓包结果（19:27 分析）：**200 条 DECRYPT**、93 条千问相关，但**无任何模型对话请求**（仅 OPTIONS 预检 + 账户/配置类：`/api/v1/agent/model/panel`、`/api/v1/cowork/remote/devices` 等）。说明应用在有 MITM 证书时启动阶段校验失败，没能进入对话状态。
- [x] 完整恢复：代理回 7897、CA 卸载、18081 停止、临时证书清理（19:27 完成）

## 原则

- 抓包本身只读、不产生模型请求 → 零风控风险，可直接做。
- 重启应用 / 改系统代理 / 改环境变量 / 发推理请求 → 需用户单独授权。
- 每次只做一步，失败不重试。
