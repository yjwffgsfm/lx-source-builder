/**
 * 探针：在 vm 沙箱里把音源脚本跑起来，看它注册了什么、向哪里要歌；并负责调度这些脚本。
 *
 * 这些脚本基本都混淆过（jsjiami / obfuscator.io），静态抠不出后端地址。但它们的接口很窄：
 * 拿到 `globalThis.lx` 之后只会 on('request') 收活、send('inited') 报能力、用 lx.request
 * 发请求。所以把 lx 换成我们自己的一套，脚本照跑，能力清单和它真正请求的 URL 就都录下来了。
 *
 * 隔离分两层：
 *   - 进程层：脚本一律在常驻子进程（`--worker`）里跑，一个进程崩溃只丢它手上的那一个脚本，
 *     父进程拿到的是一条 `loaded: false` 的失败条目。常驻是因为本机一次启动要 105 ms，
 *     一百多个脚本光启动就十几秒。
 *   - 上下文层：子进程内部用 vm 把脚本要的全局收窄到几个，把 `lx` 表面的原型链拆掉，
 *     跑完清掉脚本留下的定时器。vm 只是同进程内的隔离上下文，不是安全边界，这里挡的是误伤。
 */
import vm from 'node:vm'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { cpus } from 'node:os'
import { fileURLToPath } from 'node:url'
import { inflateSync, inflateRawSync, deflateSync, deflateRawSync } from 'node:zlib'
import { createHash, randomBytes, publicEncrypt, createCipheriv, createDecipheriv } from 'node:crypto'
import { httpRequest, describeError, mapLimit, workerEnv } from './io.js'

/**
 * 默认测试曲目。
 *
 * QQ 音乐上有周杰伦《青花瓷》和 S.H.E《热带雨林》的原版；网易云没有这两首的原版
 * （版权原因，搜出来全是翻唱），所以 wy 用的是同名、时长接近原曲的完整录音 ——
 * 测的是「这个后端能不能给出整首歌」，不是「有没有这两首的版权」。
 * 五个平台各配两首：没有曲目的平台会被整段跳过，报告里只能写「缺测试曲目」，
 * 那个平台的后端就一条也进不了产物 —— 缺的就是酷狗、酷我、咪咕这类。
 */
export const DEFAULT_TRACKS = {
  wy: [
    { songmid: '259138', name: '青花瓷', singer: '刘芳' },
    { songmid: '1929370348', name: '热带雨林', singer: '汤圆圆' },
  ],
  tx: [
    { songmid: '002qU5aY3Qu24y', name: '青花瓷', singer: '周杰伦' },
    { songmid: '003uqixR0MtCUw', name: '热带雨林', singer: 'S.H.E' },
  ],
  // 酷我要数字 rid（接口参数是 mid），别加 MUSIC_ 前缀
  kw: [
    { songmid: '23928868', name: '青花瓷', singer: '周杰伦' },
    { songmid: '493465004', name: '海阔天空', singer: 'BEYOND' },
  ],
  // 酷狗要 FileHash
  kg: [
    { songmid: '37A8F50A9EC3B267C3CC6BEC633D9C4A', name: '青花瓷', singer: '周杰伦' },
    { songmid: 'C41E80A18D1448FA47086372999C7F43', name: '海阔天空', singer: 'BEYOND' },
  ],
  // 咪咕要 copyrightId
  mg: [
    { songmid: '60054701991', name: '青花瓷', singer: '周杰伦' },
    { songmid: '6005751RNVE', name: '海阔天空', singer: 'BEYOND' },
  ],
}

const LX_EVENT_NAMES = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' }

/** 当前在跑的 slot（平台×曲目）；请求归因靠它，别让同一脚本的并发请求记到别人头上。 */
const slotStore = new AsyncLocalStorage()

function headersToObject(headers) {
  const out = {}
  if (!headers) return out
  for (const [k, v] of headers.entries()) out[k.toLowerCase()] = v
  return out
}

/** 断开宿主原型链：脚本拿不到 `fn.constructor`，就少了一条直通宿主 Function 的路。 */
function detachPrototype(fn) {
  if (typeof fn !== 'function') return fn
  try { Object.setPrototypeOf(fn, null) } catch { /* 有些内置函数不可改 */ }
  return fn
}

/** LX 的 utils.crypto 里那几个最常被用到的，用 node:crypto 兜住。 */
function cryptoShim() {
  const toBuf = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v)))
  const isEcb = (mode) => String(mode || 'cbc').toLowerCase().includes('ecb')
  // LX 允许 16 / 24 / 32 字节三种密钥，截断成 16 会让 192/256 位的后端全解错
  const algo = (key) => {
    const bytes = toBuf(key).length
    return `aes-${bytes >= 32 ? 256 : bytes >= 24 ? 192 : 128}`
  }
  return {
    md5: detachPrototype((v) => createHash('md5').update(toBuf(v)).digest('hex')),
    sha1: detachPrototype((v) => createHash('sha1').update(toBuf(v)).digest('hex')),
    randomBytes: detachPrototype((n) => randomBytes(n)),
    aesEncrypt: detachPrototype((buffer, mode, key, iv) => {
      const cipher = createCipheriv(algo(key) + (isEcb(mode) ? '-ecb' : '-cbc'), toBuf(key), isEcb(mode) ? null : toBuf(iv).subarray(0, 16))
      return Buffer.concat([cipher.update(toBuf(buffer)), cipher.final()])
    }),
    aesDecrypt: detachPrototype((buffer, mode, key, iv) => {
      const decipher = createDecipheriv(algo(key) + (isEcb(mode) ? '-ecb' : '-cbc'), toBuf(key), isEcb(mode) ? null : toBuf(iv).subarray(0, 16))
      return Buffer.concat([decipher.update(toBuf(buffer)), decipher.final()])
    }),
    rsaEncrypt: detachPrototype((buffer, key) => publicEncrypt(
      { key: String(key).replace(/\\n/g, '\n'), padding: 1 /* RSA_PKCS1_PADDING */ },
      toBuf(buffer),
    )),
  }
}

/**
 * 定时器垫片：记下脚本开过的每一个定时器，探完统一清掉。
 * 音源脚本常留一个心跳 interval，不清理会让进程一直挂着。
 */
function createTimers() {
  const active = new Map()
  let seq = 0
  const set = (repeat) => detachPrototype((callback, ms, ...args) => {
    const id = ++seq
    if (typeof callback !== 'function') return id
    const handle = repeat
      ? setInterval(callback, ms, ...args)
      : setTimeout(() => { active.delete(id); try { callback(...args) } catch { /* 脚本自己的锅 */ } }, ms)
    active.set(id, { repeat, handle })
    return id
  })
  const clear = detachPrototype((id) => {
    const entry = active.get(id)
    if (!entry) return
    active.delete(id)
    if (entry.repeat) clearInterval(entry.handle)
    else clearTimeout(entry.handle)
  })
  return {
    api: { setTimeout: set(false), setInterval: set(true), clearTimeout: clear, clearInterval: clear },
    dispose() {
      for (const entry of active.values()) {
        if (entry.repeat) clearInterval(entry.handle)
        else clearTimeout(entry.handle)
      }
      active.clear()
    },
  }
}

function buildSandbox(record, options, script) {
  // 有的脚本一次取链要先搜索、再换 id、再取直链，40 次不够用
  const requestBudget = options.maxRequests || 60
  let requestCount = 0
  const timers = createTimers()

  const lx = Object.create(null)
  lx.EVENT_NAMES = LX_EVENT_NAMES
  lx.env = 'desktop'
  lx.version = '2.0.0'
  // 新版 LX 会把脚本自己的注释头交给脚本（不少脚本用来拼请求标识）
  const meta = (script && script.meta) || {}
  lx.currentScriptInfo = Object.assign(Object.create(null), {
    name: meta.name || '',
    version: meta.version || '',
    author: meta.author || '',
    description: meta.description || '',
    homepage: meta.homepage || '',
  })
  lx.on = detachPrototype((name, handler) => {
    if (typeof handler === 'function') record.handlers[name] = handler
  })
  lx.send = detachPrototype((name, data) => {
    record.sent.push({ name, data })
    return Promise.resolve()
  })
  lx.request = detachPrototype((url, reqOptions, callback) => {
    const opts = reqOptions || {}
    const slot = slotStore.getStore()
    const entry = { url: String(url), method: (opts.method || 'GET').toUpperCase(), status: 0, error: '', slot: slot ? slot.id : -1 }
    record.requests.push(entry)

    if (requestCount++ >= requestBudget) {
      entry.error = '探针请求数超过上限'
      try { callback(new Error(entry.error)) } catch { /* 脚本自己抛的，忽略 */ }
      return () => {}
    }

    const controller = new AbortController()
    const body = opts.body === undefined ? undefined : (Buffer.isBuffer(opts.body) ? opts.body : String(opts.body))

    httpRequest(entry.url, {
      method: entry.method,
      headers: opts.headers || {},
      body,
      timeout: options.requestTimeout || 12000,
      signal: controller.signal,
      allowPrivateNetwork: options.allowPrivateNetwork === true,
    }).then((res) => {
      if (controller.signal.aborted) return
      entry.status = res.status
      const text = res.body.toString('utf8')
      const response = { statusCode: res.status, status: res.status, headers: headersToObject(res.headers), body: text }
      try { callback(null, response, text) } catch (error) { entry.error = '脚本处理响应时抛错：' + ((error && error.message) || error) }
    }).catch((error) => {
      if (controller.signal.aborted) return
      entry.error = describeError(error)
      try { callback(error) } catch { /* 交给脚本自己处理 */ }
    })

    return detachPrototype(() => controller.abort())
  })
  lx.utils = {
    crypto: cryptoShim(),
    buffer: {
      from: detachPrototype((v, enc) => Buffer.from(v, enc)),
      bufToString: detachPrototype((buf, format) => Buffer.from(buf).toString(format || 'utf8')),
    },
    // 解密脚本常自带一段 deflate/base64 解压，这里用 node:zlib 兜住同步版本
    zlib: {
      inflate: detachPrototype((buf) => inflateSync(Buffer.from(buf))),
      inflateRaw: detachPrototype((buf) => inflateRawSync(Buffer.from(buf))),
      deflate: detachPrototype((buf) => deflateSync(Buffer.from(buf))),
      deflateRaw: detachPrototype((buf) => deflateRawSync(Buffer.from(buf))),
    },
  }

  // 混淆脚本会调 console 上任意名字的方法（table / trace / group…），用 Proxy 全接住
  const consoleStub = new Proxy({}, { get: (_target, key) => (key === 'then' ? undefined : () => {}) })

  // 只放脚本真正会碰的全局。Object / Array / Promise / JSON / Math / Date 这些让 context
  // 用自己的 realm 内建，别把宿主的那份塞进来。
  const sandbox = {
    lx,
    console: consoleStub,
    setTimeout: timers.api.setTimeout,
    clearTimeout: timers.api.clearTimeout,
    setInterval: timers.api.setInterval,
    clearInterval: timers.api.clearInterval,
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  sandbox.self = sandbox
  return { context: vm.createContext(sandbox), timers }
}

/** 跑一个脚本。 */
export async function probeScript(script, options = {}) {
  const text = options.text
  const result = { source: script.source || '', group: script.group || '', file: script.file, loaded: false, error: '', platforms: {}, attempts: [] }
  if (!text) {
    result.error = '没有脚本文本'
    return result
  }

  const record = { handlers: {}, sent: [], requests: [] }
  const tracks = options.tracks || DEFAULT_TRACKS
  const { context, timers } = buildSandbox(record, options, script)
  try {
    vm.runInContext(text, context, { filename: script.file, timeout: options.runTimeout || 15000 })
    result.loaded = true
  } catch (error) {
    result.error = '加载失败：' + ((error && error.message) || error)
    return result
  }

  try {
    return await collectCapabilities(record, result, tracks, options)
  } finally {
    timers.dispose()
  }
}

/** 一个 slot = 一次「某个平台 × 某首测试曲目」的取链。 */
async function runSlot(record, slot, options) {
  const { platform, quality, track, id } = slot
  const before = record.requests.length
  const attempt = { platform, quality, track: track.songmid, ok: false, url: '', error: '' }
  const handler = record.handlers[LX_EVENT_NAMES.request]

  try {
    const info = {
      type: quality,
      musicInfo: {
        songmid: track.songmid, songId: track.songmid, id: track.songmid, hash: track.songmid,
        name: track.name, singer: track.singer, source: platform,
      },
    }
    // 两个 promise 都要吃掉自己的 rejection：race 输掉的那一个如果没人接，
    // 就是一个 unhandledRejection，会把整个进程带走。
    const handlerPromise = Promise.resolve(slotStore.run({ id }, () => handler({ source: platform, action: 'musicUrl', info })))
    handlerPromise.catch(() => {})

    let timer = null
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('处理器超时')), options.handlerTimeout || 20000)
    })
    timeoutPromise.catch(() => {})

    let value
    try {
      value = await Promise.race([handlerPromise, timeoutPromise])
    } finally {
      if (timer) clearTimeout(timer)
    }
    const url = typeof value === 'string' ? value : (value && (value.url || value.data)) || ''
    if (/^https?:\/\//i.test(String(url))) {
      attempt.ok = true
      attempt.url = String(url)
    } else {
      attempt.error = '没返回 http 直链：' + JSON.stringify(value).slice(0, 160)
    }
  } catch (error) {
    attempt.error = describeError(error) || '处理器报错'
  }

  attempt.requests = record.requests.slice(before)
    .filter((r) => r.slot === id)
    .map((r) => ({ url: r.url, status: r.status, method: r.method, error: r.error }))
  return attempt
}

async function collectCapabilities(record, result, tracks, options) {
  const inited = record.sent.filter((s) => s.name === 'inited').pop()
  const sources = (inited && inited.data && inited.data.sources) || {}
  for (const [platform, info] of Object.entries(sources)) {
    if (!info || info.type !== 'music') continue
    result.platforms[platform] = Array.isArray(info.qualitys) ? [...info.qualitys] : []
  }

  const handler = record.handlers[LX_EVENT_NAMES.request]
  if (typeof handler !== 'function') {
    result.error = '没有注册 request 处理器'
    return result
  }

  // 有的脚本不 send('inited')，能力清单是空的，但 request 处理器照样能用。
  // 这种情况退化成按 LX 的五大平台逐个试探，能出链就说明它其实支持。
  if (!Object.keys(result.platforms).length) {
    for (const platform of options.fallbackPlatforms || ['wy', 'tx', 'kw', 'kg', 'mg']) {
      result.platforms[platform] = ['320k']
    }
    result.platformsGuessed = true
  }

  // 每个平台挑最高音质测一次；一百多张网撒下去没必要
  const order = ['flac24bit', 'flac', '320k', '128k']
  const slots = []
  for (const [platform, qualities] of Object.entries(result.platforms)) {
    const quality = order.find((q) => qualities.includes(q)) || qualities[0]
    const allTracks = tracks[platform] || []
    const list = options.tracksPerPlatform ? allTracks.slice(0, options.tracksPerPlatform) : allTracks
    if (!list.length) {
      result.attempts.push({ platform, quality, ok: false, skipped: true, error: '没有测试曲目' })
      continue
    }
    // 配了几首就测几首：多首歌投票比单曲更能说明问题
    for (const track of list) slots.push({ platform, quality, track, id: slots.length })
  }

  const width = Math.max(1, Math.min(3, options.slotConcurrency || 2))
  const attempts = await mapLimit(slots, width, (slot) => runSlot(record, slot, options))
  result.attempts.push(...attempts)
  return result
}

/* ── 常驻子进程池 ─────────────────────────────────────────────────────────── */

const WORKER_ENTRY = fileURLToPath(new URL('./probe.js', import.meta.url))
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

function childEnv() {
  return workerEnv()
}

/**
 * 探针子进程只读插件自身代码，不写文件、不起子进程。
 * vm 不是安全边界；权限模型用于在脚本逃逸时把影响限制在网络与内存里。
 */
function workerArgs() {
  const major = Number(String(process.versions.node || '').split('.')[0])
  const permission = major >= 23 ? '--permission' : (major >= 20 ? '--experimental-permission' : '')
  return [
    ...(permission ? [permission, `--allow-fs-read=${PLUGIN_ROOT}`] : []),
    WORKER_ENTRY,
    '--worker',
  ]
}

/** 只把可序列化的部分交给子进程：`log` 这类函数跨不过进程边界。 */
function serializeOptions(options = {}) {
  return {
    tracks: options.tracks,
    runTimeout: options.runTimeout,
    requestTimeout: options.requestTimeout,
    handlerTimeout: options.handlerTimeout,
    maxRequests: options.maxRequests,
    tracksPerPlatform: options.tracksPerPlatform,
    fallbackPlatforms: options.fallbackPlatforms,
    slotConcurrency: options.slotConcurrency,
    allowPrivateNetwork: options.allowPrivateNetwork === true,
  }
}

/**
 * 一个 slot 里脚本常常串行问好几次接口（搜索 → 换 id → 取直链），
 * 硬超时只按「一次请求」算会把正常脚本误判成卡死。
 */
const SERIAL_REQUESTS_PER_SLOT = 3

/**
 * 子进程的硬超时：加载 + 每个 slot 至少跑一轮处理器时间，再留一段启动开销。
 * 超了直接杀掉，判这个脚本失败 —— 比让整个流水线挂死强。
 */
export function probeTimeout(options = {}) {
  if (options.probeTimeout) return options.probeTimeout
  const tracks = options.tracks || DEFAULT_TRACKS
  const perTrack = (options.handlerTimeout || 20000) + (options.requestTimeout || 12000) * SERIAL_REQUESTS_PER_SLOT
  const width = Math.max(1, Math.min(3, options.slotConcurrency || 2))
  let slots = 0
  for (const list of Object.values(tracks)) {
    if (!Array.isArray(list)) continue
    slots += options.tracksPerPlatform ? Math.min(list.length, options.tracksPerPlatform) : list.length
  }
  if (!slots) slots = 5
  const budget = (options.runTimeout || 15000) + Math.ceil(slots / width) * perTrack + 15000
  return Math.min(Math.max(budget, 45000), 600000)
}

function failureResult(script, error) {
  return {
    source: (script && script.source) || '',
    group: (script && script.group) || '',
    file: (script && script.file) || '',
    loaded: false,
    error,
    platforms: {},
    attempts: [],
  }
}

/**
 * 常驻探针池。
 *
 * 每个 worker 从 stdin 收一行 JSON、往 stdout 回一行 JSON；父进程一次只给它一个 job，
 * 所以不需要 id 对账以外的并发控制。worker 崩了只丢手上那一个 job，池自动补员。
 */
export function createPool(size, options = {}) {
  const log = options.log || (() => {})
  const maxJobs = options.workerMaxJobs || 24
  const lifetime = options.workerLifetime || 120000
  const slots = new Set()
  const queue = []
  let seq = 0
  let closed = false

  const spawnSlot = () => {
    const child = spawn(process.execPath, workerArgs(), { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv() })
    const slot = { child, jobs: 0, startedAt: Date.now(), busy: false, pending: null, dead: false }
    let tail = ''
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => { if (tail.length < 4096) tail += chunk })
      child.stderr.on('error', () => {})
    }
    // 子进程刚退时管道已断，写失败走的是 'error' 事件；没人接就会变成进程级异常
    child.stdin.on('error', () => {})
    createInterface({ input: child.stdout }).on('line', (line) => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (!slot.pending || msg.id !== slot.pending.id) return
      slot.pending.finish(msg)
    })
    child.on('error', () => { /* exit 会跟着来 */ })
    child.on('exit', (code, signal) => {
      slot.dead = true
      slots.delete(slot)
      if (slot.pending) {
        const detail = tail.trim().split('\n').slice(-2).join(' ')
        slot.pending.finish({ t: 'fail', error: `子进程退出（退出码 ${code}，信号 ${signal || '无'}）` + (detail ? '：' + detail : '') })
      }
      if (!closed) {
        slots.add(spawnSlot())
        pump()
      }
    })
    slots.add(slot)
    return slot
  }

  const retire = (slot) => {
    if (slot.dead || slot.busy) return
    slot.dead = true
    try { slot.child.stdin.end() } catch { /* 已经关了 */ }
    try { slot.child.kill() } catch { /* 已经退了 */ }
  }

  const runOn = (slot, script) => new Promise((resolve) => {
    const id = ++seq
    slot.busy = true
    let settled = false
    const limit = probeTimeout(options)
    const timer = setTimeout(() => {
      // 先把槽摘掉再杀：否则 finish 里的 pump 会把下一单塞进这条已经断掉的管道
      slot.dead = true
      slots.delete(slot)
      try { slot.child.kill('SIGKILL') } catch { /* 已经退了 */ }
      finish({ t: 'fail', error: `探针超时（${Math.round(limit / 1000)}s）` })
    }, limit)
    if (typeof timer.unref === 'function') timer.unref()

    function finish(msg) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      slot.pending = null
      slot.busy = false
      slot.jobs++
      const result = msg && msg.result ? msg.result : failureResult(script, (msg && msg.error) || '子进程没有返回结果')
      resolve(result)
      if (slot.jobs >= maxJobs || Date.now() - slot.startedAt > lifetime) retire(slot)
      else pump()
    }

    slot.pending = { id, finish }
    try {
      slot.child.stdin.write(JSON.stringify({
        t: 'job',
        id,
        script: { path: script.path, file: script.file, group: script.group, source: script.source, meta: script.meta, text: script.text },
        options: serializeOptions(options),
      }) + '\n')
    } catch (error) {
      finish({ t: 'fail', error: '任务写入子进程失败：' + describeError(error) })
    }
  })

  function pump() {
    while (queue.length) {
      let idle = null
      for (const slot of slots) if (!slot.busy && !slot.dead) { idle = slot; break }
      if (!idle) return
      const job = queue.shift()
      runOn(idle, job.script).then(job.resolve)
    }
  }

  const target = Math.max(1, Math.min(32, Number(size) || 1))
  for (let i = 0; i < target; i++) spawnSlot()

  return {
    size: target,
    run(script) {
      return new Promise((resolve) => { queue.push({ script, resolve }); pump() })
    },
    close() {
      closed = true
      while (queue.length) queue.shift().resolve(failureResult({}, '探针池已关闭'))
      for (const slot of slots) {
        if (slot.pending) slot.pending.finish({ t: 'fail', error: '探针池已关闭' })
        try { slot.child.stdin.end() } catch { /* 已经关了 */ }
        try { slot.child.kill() } catch { /* 已经退了 */ }
      }
      slots.clear()
    },
  }
}

/** 默认并发：本机核数减一，2 到 8 之间。 */
export function defaultConcurrency() {
  return Math.min(8, Math.max(2, cpus().length - 1))
}

/**
 * 一串脚本并发跑（单个脚本内的 slot 也并发）。
 * 单条出错不拖垮整批：池会给每个失败补一条结构完整的条目。
 */
export async function probeAll(scripts, options = {}) {
  const log = options.log || (() => {})
  const size = Math.max(1, Math.min(32, Number(options.concurrency) || defaultConcurrency()))
  const pool = createPool(size, { ...options, log })
  let done = 0
  // 并发全部交给池自己的队列；这里只负责读文件与记账
  try {
    return await Promise.all(scripts.map(async (script) => {
      let text = script.text
      if (text === undefined && script.path) {
        try { text = await readFile(script.path, 'utf8') } catch { text = '' }
      }
      const result = text
        ? await pool.run({ ...script, text })
        : failureResult(script, '脚本文件读不出来')
      done++
      log(`探测 ${done}/${scripts.length}：${script.group ? script.group + '/' : ''}${script.file}`)
      return result
    }))
  } finally {
    pool.close()
  }
}

/* ── 子进程入口：`node probe.js --worker` ─────────────────────────────────── */

function startWorker() {
  /** 脚本自己漏出来的异常/拒绝：记一行，别让它升级成进程级致命错误。 */
  let stray = ''
  const remember = (value) => { if (!stray) stray = (value && value.message) || String(value) }
  process.on('unhandledRejection', remember)
  process.on('uncaughtException', remember)

  // 父进程可能先退出：管道写失败走 'error' 事件，别让它变成异常
  process.stdout.on('error', () => {})
  const write = (msg) => { process.stdout.write(JSON.stringify(msg) + '\n') }
  let chain = Promise.resolve()

  const input = createInterface({ input: process.stdin })
  input.on('line', (line) => {
    chain = chain.then(async () => {
      let job
      try { job = JSON.parse(line) } catch { return }
      const script = job.script || {}
      stray = ''
      let result
      try {
        const text = script.text || (script.path ? await readFile(script.path, 'utf8') : '')
        result = await probeScript(script, { ...(job.options || {}), text })
      } catch (error) {
        result = failureResult(script, '探针异常：' + ((error && error.message) || error))
      }
      if (stray) {
        // 漏网的错误单独记一笔：它能说明这个脚本内部不稳，但不代表它取不到歌 ——
        // 只有当它一条直链都没拿到时，才把这条错误升级成这个脚本的判定依据。
        result.strayError = stray
        const hasUrl = (result.attempts || []).some((a) => a && a.ok)
        if (!hasUrl && !result.error) result.error = '脚本内部抛出了未处理的错误：' + stray
      }
      write({ t: 'done', id: job.id, result })
    })
  })
  input.on('close', () => {
    // 先把排队的结果写完再退；stdout 是管道，直接 exit 会把缓冲截掉
    chain.catch(() => {}).then(() => process.stdout.write('', () => process.exit(0)))
  })
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly && process.argv[2] === '--worker') startWorker()
