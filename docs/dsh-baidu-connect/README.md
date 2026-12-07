# dsh-baidu-connect · 实现

把本机已登录的**百度搭子（DuMate）**接入 DSH 模型选择器。provider id `baidu-dumate`。

## 1. 架构（模式 B：本地官方代理端口）

```
DSH → pi-ai(openai-completions) → POST http://127.0.0.1:<插件随机端口>/v1/chat/completions
     → 插件本地转发代理（每次请求现读端口/模型）
     → http://127.0.0.1:<DuMate desk-main 端口>/api/qianfanproxy/v1/chat/completions
       （DuMate 官方进程自己带鉴权）
```

- 插件只做**转发**，不携带真实密钥；对上游用 `Authorization: Bearer nokey`，
  真正的鉴权由 DuMate 桌面进程完成。
- **每次请求**都重新解析 DuMate 的运行配置，因此 DuMate 重启换端口后自动跟随，
  无需重启 DSH（见 BUGFIXES #2）。

## 2. 凭据 / 端口来源

| 项 | 来源 |
| --- | --- |
| desk-main 端口 | `%APPDATA%\qianfan-desktop-app\qianfan_desk_xdg\...\config\opencode\opencode.json`（按账号 hash 嵌套） |
| 模型清单 | DuMate 的 `model-cache.json` |
| 鉴权 | 无需插件提供；`Bearer nokey` + 官方进程 |

## 3. 本插件提供的能力

- 注册 `baidu-dumate` provider，带兜底模型列表（GLM-5 / GLM-5.4 / DeepSeek-V4 Pro /
  ERNIE-5.5 Flash Preview / Qwen-4 Max / Kimi-K3.1 Pro）。
- **图片输入**：`resolveImageAttachmentAccess` + `IMAGE_BUDGETS`；经 DSH 的 durable
  attachment service 把图片转成 DuMate 网关可接受的格式（见 BUGFIXES #1）。

## 4. 关键文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | 本地转发代理 + 端口/模型发现 + provider 注册 |
| `README.md` | 面向用户的使用说明 |
| `TEST-REPORT-2026-12-03.md` | 图片输入修复的完整验证报告 |

关键点：
- `xdgConfigHome()` / `findDuMateConfigDir()`：按 `%APPDATA%` 找 per-account 配置。
- 本地代理路由**按 pathname**（`new URL(req.url,"http://127.0.0.1").pathname`）匹配，
  不按整串 url（pi-ai 会带 query）。
- `Readable.fromWeb(upstream.body).pipe(res)` 透传 SSE。

## 5. 边界与已知限制

- 必须 DuMate 桌面程序在运行且已登录。
- 依赖 DuMate 的私有本地代理接口（非官方开放 API），上游改版可能失效。
- 模型清单来自本地缓存，可能与账号实际可用性有偏差。

## 6. 验证方法

```powershell
# 1) 确认 DuMate 在跑、端口可读
# 2) 在 DSH 选 Baidu DuMate 的模型发一句话
# 3) 图片回归：_verify/e2e-image.mjs（before 复现失败 / after 通过 / text 纯文本回归）
& $node _verify/e2e-image.mjs after glm-53-flash "图片路径"
```
