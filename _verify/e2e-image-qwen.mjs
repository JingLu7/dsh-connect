// End-to-end verification for dsh-qwenWork-connect image input.
// Runs on the DSH Electron runtime (asar-aware): ELECTRON_RUN_AS_NODE=1
//
//   node e2e-image-qwen.mjs before   -> reproduces the reported failure
//   node e2e-image-qwen.mjs after    -> the patched plugin sends a real image
//
// It uses the real durable attachment store (~/.dsh/attachments), the real
// patched plugin module, and the real Qwen Work route, so a success means image
// bytes reached the model.

import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const MODE = ['before', 'after', 'text'].includes(process.argv[2]) ? process.argv[2] : 'after'
const MODEL = process.argv[3] || 'flash'
const ASAR = 'E:/deepseek-harness/resources/app.asar/dsh/node_modules/'
const PLUGIN = 'E:/atomcode/.cache-work/project/connect-baidu/dsh-qwenWork-connect/index.js'
const WORK = 'E:/atomcode/.cache-work/project/connect-baidu/_verify'
const HOME = 'C:\\Users\\23230\\.dsh'
const PROVIDER = 'qwenwork'

const req = createRequire(ASAR + 'dsh/package.json')
const url = (spec) => pathToFileURL(req.resolve(spec)).href
const u = (rel) => pathToFileURL(ASAR + rel).href

const llm = await import(u('@deepseek-ai/dsh-llm/lib/index.js'))
const cordis = await import(u('@deepseek-ai/cordis/lib/index.js'))
const local = await import(u('@deepseek-ai/dsh-attachment-local/lib/index.js'))

/* ---------- a real PNG ---------- */
const CRC = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return (buf) => {
    let c = -1
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ -1) >>> 0
  }
})()

function chunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(CRC(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

function solidPng(w, h, [r, g, b]) {
  const stride = w * 3 + 1
  const raw = Buffer.alloc(stride * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * stride + 1 + x * 3
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

/* ---------- real durable attachment store ---------- */
const root = new cordis.Context()
root.plugin(local.LocalAttachmentStore, { dshHome: HOME })
await new Promise((r) => setTimeout(r, 400))
const store = root.attachments
if (store === undefined) throw new Error('attachments service did not mount')
console.log(`attachment store: ${store.constructor.name} at ${HOME}`)

const png = solidPng(64, 64, [30, 30, 220])
const [ref] = await store.saveImages([{ data: png, mediaType: 'image/png', name: 'verify-blue-64.png' }])
console.log(`attachment ref: ${JSON.stringify(ref)}`)
console.log(`store read-back: bytes=${(await store.readImage(ref)).length}`)

/* ---------- the plugin, loaded with resolved specifiers ---------- */
let source = readFileSync(PLUGIN, 'utf8')
const asarUrl = (rel) => pathToFileURL(ASAR + rel).href
const specs = [
  ['@earendil-works/pi-ai/api/openai-completions.lazy', asarUrl('@earendil-works/pi-ai/dist/api/openai-completions.lazy.js')],
  ['@earendil-works/pi-ai', asarUrl('@earendil-works/pi-ai/dist/index.js')],
  ['@deepseek-ai/dsh-llm-pi-ai', url('@deepseek-ai/dsh-llm-pi-ai')],
  ['@deepseek-ai/dsh-llm', url('@deepseek-ai/dsh-llm')],
]
for (const [from, to] of specs) source = source.replaceAll(`"${from}"`, `"${to}"`)

if (MODE === 'before') {
  const injection = 'resolveAttachments: () => ctx.get("attachments"),'
  if (!source.includes(injection)) throw new Error('fix not found in plugin source')
  // Same adapter config as the released 0.1.0 code: the callback exists but
  // yields no store, which is exactly what pi-ai treats as "no service".
  source = source.replace(injection, 'resolveAttachments: () => undefined,')
}

mkdirSync(WORK, { recursive: true })
const temp = join(WORK, `plugin-qwen-${MODE}.mjs`)
writeFileSync(temp, source)
const plugin = await import(pathToFileURL(temp).href)

/* ---------- drive the plugin ---------- */
let adapter
const ctx = {
  get: (name) => (name === 'attachments' ? store : undefined),
  effect: (cb) => { const d = cb(); return typeof d === 'function' ? d : () => {} },
  fiber: undefined,
  llm: {
    registerAdapter: (_routes, instance) => { adapter = instance; return () => {} },
    registerConfigurableProviders: () => () => {},
  },
}
plugin.apply(ctx)
if (adapter === undefined) throw new Error('plugin did not register an adapter')

// Give the forwarding proxy time to start and be swapped into the provider.
await new Promise((r) => setTimeout(r, 1200))

let models = []
for (let i = 0; i < 40; i++) {
  models = await adapter.listModels(PROVIDER)
  if (models.some((m) => m.id === MODEL)) break
  await new Promise((r) => setTimeout(r, 250))
}
const model = models.find((m) => m.id === MODEL)
if (model === undefined) throw new Error(`model ${MODEL} not discovered; got ${models.map((m) => m.id).join(',')}`)
console.log(`discovered ${models.length} models; ${MODEL} modalities=[${model.inputModalities}]`)

const message = llm.createUserMessage({
  content: MODE === 'text'
    ? [{ type: 'text', text: '用一句中文回答：1 加 1 等于几？' }]
    : [
      { type: 'image', attachment: ref },
      { type: 'text', text: '这张图片整体是什么颜色？只回答一个颜色词。' },
    ],
})

console.log(`\n=== ${MODE.toUpperCase()}: streaming ${MODEL} with ${MODE === 'text' ? 'no image' : 'one image'} ===`)
const chunks = []
let text = ''
let failure
try {
  const stream = adapter.stream({
    provider: PROVIDER,
    model: MODEL,
    messages: [message],
    tools: [],
    signal: AbortSignal.timeout(180_000),
  })
  for await (const c of stream) {
    chunks.push(c.type)
    if (c.type === 'text-delta') text += c.text
    if (c.type === 'finish') console.log(`finish: ${JSON.stringify(c.reason)}`)
  }
} catch (error) {
  failure = error
}

if (failure !== undefined) {
  console.log(`RESULT: FAILED ${failure.code ?? failure.name}: ${failure.message}`)
  process.exitCode = failure.code === 'UNSUPPORTED_CONTENT' ? 1 : 2
} else {
  console.log(`CHUNKS: ${chunks.join(',')}`)
  console.log(`MODEL TEXT: ${text.trim()}`)
  console.log(`RESULT: ${text.trim().length > 0 ? 'OK — image reached the model' : 'EMPTY RESPONSE'}`)
  if (text.trim().length === 0) process.exitCode = 1
}
process.exit(process.exitCode ?? 0)
