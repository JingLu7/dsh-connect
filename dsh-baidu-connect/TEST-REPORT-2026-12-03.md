# dsh-baidu-connect 图片输入修复与验证报告

日期：2026-12-03
版本：0.1.0 → 0.1.1
验证环境：Windows，DSH 0.2.2-rc.5（Desktop，profile=desktop），DuMate 本地代理 `http://127.0.0.1:52136/api/qianfanproxy/v1`

## 1. 现象

会话里“已注入上下文”后把模型从 `deepseek-v41-flash` 切到 `glm-53-flash`，本轮直接失败：

```
本轮运行失败 pi-ai image input requires the durable attachment service
```

## 2. 根因

触发条件是**请求里含图片块**，与切换模型本身无关：

1. DuMate 的 `model-cache.json` 里 `glm-53-flash` 是 `supportsImageUnderstanding: true`，插件据此把模型注册成 `input: ["text","image"]`；`deepseek-v41-flash` 同样如此。9 个模型里有 6 个被声明可看图。
2. 因为模型声明可看图，DSH 运行时不会做 `projectImagesForTextModel` 投影，而是把 `ImageBlock` 交给 pi-ai 适配器。
3. `@deepseek-ai/dsh-llm-pi-ai` 在转换前要求 provider 适配器提供持久附件服务：

```js
// dsh-llm-pi-ai/lib/index.js:2108-2111
const containsImage = options.messages.some((m) => contentHasImage(m.content));
const attachments = containsImage ? this.config.resolveAttachments?.() : undefined;
if (containsImage && attachments === undefined) {
  throw new LlmError("pi-ai image input requires the durable attachment service", "UNSUPPORTED_CONTENT");
}
```

4. 插件构造 `PiAiAdapter` 时只传了 `profiles / auth / resolveApiKey`，没有 `resolveAttachments` / `resolveImageAccess`，于是任何带图片的请求都在**发出网络请求之前**被判失败。

所以：**不是“切到了不支持图片的模型”，恰恰是“切到了声明支持图片的模型”才走进这条分支；插件没接附件服务才失败。**

## 3. 修复

`index.js`：

- 从 `@deepseek-ai/dsh-llm` 引入 `resolveImageAttachmentAccess`；
- `buildAdapter(ctx, getProvider)` 增加两个回调，与官方 `@deepseek-ai/dsh-llm-pi-ai` 的写法一致（`src/index.ts:243-248`）：

```js
resolveAttachments: () => ctx.get("attachments"),
resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
  attachments,
  (hostPath) => ctx.get("fs")?.processPathFromHostPath(hostPath),
  ref
)
```

- `package.json`：`@deepseek-ai/dsh-llm` 下界提到 `0.2.2-rc.5`（`resolveImageAttachmentAccess` 的可用版本），版本号 0.1.1；
- `README.md`：补图片输入的限制说明。

## 4. 验证

验证脚本：`_verify/e2e-image.mjs`（用 DSH 自带 Electron 运行时执行，可读 asar）。

它不 mock 关键组件：

- 真附件库：挂载 `@deepseek-ai/dsh-attachment-local` 的 `LocalAttachmentStore`，根目录 `~/.dsh`，用 `saveImages()` 存一张真实 64×64 红色 PNG，拿到真实 `sha256:` 引用；
- 真插件代码：读取 `dsh-baidu-connect/index.js`（只把裸模块名换成 asar 内绝对路径），调用插件的 `apply()`，取它注册的真实 `PiAiAdapter`；
- 真上游：适配器 → 插件自带本地转发代理 → DuMate `glm-53-flash`。

### 4.1 修复前（复现）

```
attachment ref: {"attachmentId":"sha256:89a6caab...","mediaType":"image/png","width":64,"height":64,"bytes":178}
discovered 9 models; glm-53-flash modalities=[text,image]
=== BEFORE: streaming glm-53-flash with one image ===
RESULT: FAILED UNSUPPORTED_CONTENT: pi-ai image input requires the durable attachment service
```

与用户看到的现象完全一致。

### 4.2 修复后（端到端）

```
=== AFTER: streaming glm-53-flash with one image ===
finish: {"kind":"stop"}
MODEL TEXT: 红色
RESULT: OK — image reached the model
```

模型答出“红色”，说明图片字节确实经过附件服务、pi-ai 转换和本地代理到达了上游，DuMate 网关也接受 `image_url`。

### 4.3 回归

```
=== TEXT: streaming glm-53-flash with no image ===
MODEL TEXT: 1 加 1 等于 2。
RESULT: OK
```

纯文本请求不受影响（该路径不会调用 `resolveAttachments`）。

### 4.4 语法

`DeepSeek Harness.exe --check index.js` → exit 0。

## 5. 未覆盖 / 注意

- 真实 UI 会话（网页侧图片上传 → agent loop）没有走一遍；上面的验证绕过了 agent loop，直接驱动适配器。差异点在于 `LlmRuntime` 的消息投影，而它只在“模型不支持图片”时才改写消息，与本次失败点无关。
- 修改的是 link 安装的源目录，需重启 DSH（或等插件重载）后对现有会话生效；已在失败会话里恢复的图片附件会被继续复用，无需重新上传。
- 图片体积上限沿用插件的 `IMAGE_BUDGETS`（单图 1 MiB、合计 20 MiB base64、`maxRequestImages` 1e6）。因为数量上限极高，图片不会被计数型 offload 回收，长会话里旧图片会一直随请求发送。
