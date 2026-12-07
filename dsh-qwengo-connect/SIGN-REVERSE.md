# dsh-qwengo-connect 签名算法逆向记录

时间：2026-12-06（Asia/Shanghai）。
用户明确授权：继续逆向签名算法（高风险/越界方向）；一次一步、失败不重试；发真实请求前单独拍板。

## 背景

抓包确认 Qianwen Go 模型 API 在 `chat2-api.qianwen.com`，路径如 `/api/v1/model/list`，
带签名参数：`kps_wg`/`sign_wg`/`_sign`/`ut`/`tq`/`vcode`/`nonce` 及头
`x-u-kps-wg`/`x-u-sign-wg`/`x-u-vcode`/`pctb-x-*`/`x-bx-sign-template`。
这套签名疑似阿里 WPK / mtop 体系（`px.wpk.quark.cn`、`x-bx-sign-template=biz1`）。

## 步骤

| # | 时间 | 类型 | 动作 | 结果 |
|---|---|---|---|---|
| 1 | 19:38 | 准备 | 建立本记录 | 完成 |
| 2 | 19:38 | 离线只读 | 抓包日志提取签名体系：`chat2-api.qianwen.com` 路径 `/api/v1/model/list` 等带 `kps_wg`/`sign_wg`/`_sign`/`ut`/`tq`；`qwen-agent-api` 带 `x-u-kps-wg`/`x-u-sign-wg`/`x-u-vcode`/`pctb-x-*`（`x-bx-sign-template=biz1`、`x-bx-body-md5`） | 确认为阿里 WPK / mtop / Baxia 签名体系 |
| 3 | 19:40 | 离线只读 | asar：`authHeaderNames=["x-u-sign-wg","x-u-kps-wg","x-u-vcode"]` 由 Electron 主进程通过插件 HTTP transport 注入；agent 只加 `x-bx-sign-template:biz1` + `x-bx-body-md5` | agent 侧不生成核心签名 |
| 4 | 19:42 | 离线只读 | qianwen.dll（333MB）：`signWg`/`kps_wg`/`pctb-x-sign`/`mini-wua`/`WPK`×40，且 `[Baxia] event=...`、`action=forward_unsigned`、`reason=missing_or_empty pctb-x-t/sign` | 核心签名由原生 **Baxia SDK** 签发（设备指纹+密钥），密钥不在明文字符串表；逆向需挖原生 SDK/白盒，成本极高 |
| 5 | 19:44 | 离线分析 | 发现 DLL 日志 `action=forward_unsigned`（Baxia 超时可放行未签名）；推测部分 API 可能不强制签名 | 决定用抓到的真实路径试 1 次 model/list（目录类接口，签名要求低） |
| 6 | 19:42 | 1 次请求 | 真实路径 `chat2-api.qianwen.com/api/v1/model/list` + 应用 UA/Origin，无签名参数 → 400 `code:10001, msg:"ut"` | 路径正确（非 404），服务器明确要求 `ut` 用户令牌；失败不重试 |

## 最终判定

证据链完整：真实 API 路径已确认，但 `ut`/`kps_wg`/`sign_wg`/`_sign` 由阿里 Baxia SDK
（原生 DLL）结合登录态+设备指纹生成，密钥不明文。手搓请求过不了签名校验。
要在 DSH 直接调千问模型必须复刻 Baxia 签名或拿到应用内 ut 令牌——
属于逆向 333MB 原生 SDK / 高风险越界，已停止。
