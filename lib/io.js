/**
 * 采集 + 网络 + zip：通往外面世界的唯一一层。
 *
 * 链路有 TLS 检查时（企业代理、安全软件），Node 自带的 Mozilla 根证书不认那张中间人证书，
 * 原生 fetch 会直接 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`；浏览器和 curl 读的是系统证书库。
 * 这里在首次请求前把系统 CA 并入 Node 默认库，而不是关掉证书校验。
 */
import tls from 'node:tls'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'

export const UA = 'lx-source-builder/1.0 (+DSH plugin)'

const RAW_BASE = 'https://raw.githubusercontent.com'
const API_BASE = 'https://api.github.com'
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
const MAX_SCRIPT_BYTES = 8 * 1024 * 1024
const MAX_REDIRECTS = 5

/**
 * 系统加速工具（Steam++ / Watt Toolkit 等）会把 GitHub 域名写进 hosts 指向 127.0.0.1，
 * 由本机反向代理转发。采集阶段只认这些由 GitHub 控制的固定域名；脚本后来声明的任意
 * 后端 URL 仍走完整的公网校验，不允许借本机地址绕过。
 */
const GITHUB_ACCELERATOR_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
])

function isLoopbackAddress(address) {
  if (address === '::1') return true
  const parts = String(address).split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/**
 * 这个主机名是否正被本机 hosts 加速器接管。
 * 只允许 GitHub 自己的域名解析到回环地址；其它域名解析到内网/回环依旧拒绝。
 */
export function isGithubLocalAccelerator(host, addresses) {
  return GITHUB_ACCELERATOR_HOSTS.has(String(host).toLowerCase())
    && Array.isArray(addresses) && addresses.length > 0 && addresses.every(isLoopbackAddress)
}

/** 子进程只拿运行所需变量：探针会跑第三方脚本，不能继承宿主凭据。 */
export function workerEnv() {
  const keep = ['PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'windir', 'TEMP', 'TMP', 'TMPDIR']
  const env = {}
  for (const key of keep) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  if (process.versions && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

const BLOCKED_NETWORKS = new net.BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED_NETWORKS.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32],
]) BLOCKED_NETWORKS.addSubnet(network, prefix, 'ipv6')

function isBlockedAddress(address) {
  const family = net.isIP(address)
  if (!family) return true
  if (family === 4) return BLOCKED_NETWORKS.check(address, 'ipv4')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return BLOCKED_NETWORKS.check(mapped[1], 'ipv4')
  return BLOCKED_NETWORKS.check(address, 'ipv6')
}

/**
 * 只放行公网 HTTP(S)：拒绝非网页协议、URL 内凭据、本机/内网/保留网段，以及解析到这些地址的主机名。
 * 测试的本地回环服务需要显式传 allowPrivateNetwork。
 */
async function assertPublicHttpUrl(input, allowPrivateNetwork) {
  let url
  try {
    url = input instanceof URL ? input : new URL(String(input))
  } catch {
    throw new Error('无效的 URL：' + String(input).slice(0, 160))
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只允许 http/https：' + url.protocol)
  if (url.username || url.password) throw new Error('URL 不允许携带账号或口令')
  if (allowPrivateNetwork === true) return url
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) throw new Error('禁止访问本机或内网地址：' + host)
  let addresses
  if (net.isIP(host)) addresses = [host]
  else {
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((item) => item.address)
    } catch {
      throw new Error('域名解析失败：' + host)
    }
  }
  if (addresses.length === 0 || (!isGithubLocalAccelerator(host, addresses) && addresses.some(isBlockedAddress))) {
    throw new Error('禁止访问本机、内网或保留网段：' + host)
  }
  return url
}

export const DEFAULT_SOURCES = [
  { key: 'lxmusic', owner: 'guoyue2010', repo: 'lxmusic-', kind: 'release', label: 'LX&澜音音乐源' },
  { key: 'lxsource', owner: 'liuyunss', repo: 'LX-source', kind: 'branch', label: 'LX-source' },
]

/** 并发跑一批任务，结果按输入顺序归位。 */
export async function mapLimit(items, limit, worker) {
  const out = new Array(items.length)
  let cursor = 0
  const width = Math.max(1, Math.min(limit | 0 || 1, items.length))
  await Promise.all(Array.from({ length: width }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      out[index] = await worker(items[index], index)
    }
  }))
  return out
}

/**
 * 全局限流：池里的脚本并发 × 每个脚本的 slot 并发，乘起来很快就能把出口打爆。
 * 所有 httpRequest 都从这里取号，并发上限由流水线一次性设好。
 */
let active = 0
let ceiling = 16
const waiting = []

export function setRequestConcurrency(value) {
  ceiling = Math.max(1, Math.min(64, Number(value) || 16))
  // 新腾出的名额直接交给排队者：名额是「交棒」，拿到手的那一方不再自增计数。
  while (active < ceiling && waiting.length) {
    active++
    waiting.shift()()
  }
  return ceiling
}

/** 有空位就立刻占住，否则排队等交棒 —— 一条路径只加一次计数。 */
const acquire = () => new Promise((resolve) => {
  if (active < ceiling) {
    active++
    resolve()
    return
  }
  waiting.push(resolve)
})

const release = () => {
  const next = waiting.shift()
  // 有名额就直接转交，计数不变；没人排队时才归还
  if (next) next()
  else active = Math.max(0, active - 1)
}

let caReady = false

export function ensureTrustedCAs() {
  if (caReady) return
  caReady = true
  try {
    if (typeof tls.setDefaultCACertificates !== 'function') return
    if (typeof tls.getCACertificates !== 'function') return
    const system = tls.getCACertificates('system')
    if (!Array.isArray(system) || system.length === 0) return
    tls.setDefaultCACertificates([...tls.rootCertificates, ...system])
  } catch {
    /* 拿不到系统证书就保持默认；真连不上会在请求处报出来 */
  }
}

/** 超时与调用方中断合成一个 signal，省得两套取消逻辑各写一遍。 */
function mergeSignals(timeout, signal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeout)
  const forward = () => controller.abort(signal.reason)
  if (signal) {
    if (signal.aborted) forward()
    else signal.addEventListener('abort', forward, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', forward)
    },
  }
}

/** 读响应体，最多 maxBytes 字节；到量就取消流，不把整首歌拖进内存。 */
async function readBody(res, maxBytes) {
  if (!res.body) return Buffer.alloc(0)
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.length === 0) continue
      chunks.push(Buffer.from(value))
      total += value.length
      if (maxBytes && total >= maxBytes) break
    }
  } finally {
    try { await reader.cancel() } catch { /* 流已经结束 */ }
  }
  const buf = Buffer.concat(chunks)
  return maxBytes && buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf
}

/**
 * 发一个请求，返回缓冲区而不是解析好的 JSON —— 音频探测要按字节看。
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string,string>, timeout?: number,
 *   body?: any, signal?: AbortSignal, maxBytes?: number }} [options]
 */
export async function httpRequest(url, options = {}) {
  ensureTrustedCAs()
  const {
    method = 'GET', headers = {}, timeout = 30000, body, signal, maxBytes = 0,
    allowPrivateNetwork = false,
  } = options
  // 先取名额再起表：排队等出口的时间不该算进这一次请求的超时
  await acquire()
  let merged
  try {
    merged = mergeSignals(timeout, signal)
    let current = await assertPublicHttpUrl(url, allowPrivateNetwork)
    let verb = String(method).toUpperCase()
    let payload = body
    let res
    for (let redirects = 0; ; redirects++) {
      res = await fetch(current, {
        method: verb,
        body: payload,
        redirect: 'manual',
        signal: merged.signal,
        headers: { 'User-Agent': UA, ...headers },
      })
      if (![301, 302, 303, 307, 308].includes(res.status)) break
      const location = res.headers.get('location')
      try { await res.body?.cancel() } catch { /* 响应体无需保留 */ }
      if (!location) throw new Error('重定向缺少 Location：' + current.href)
      if (redirects >= MAX_REDIRECTS) throw new Error('重定向次数超过上限')
      current = await assertPublicHttpUrl(new URL(location, current), allowPrivateNetwork)
      if (res.status === 303) { verb = 'GET'; payload = undefined }
    }
    const buf = await readBody(res, maxBytes)
    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      body: buf,
      url: res.url,
      truncated: Boolean(maxBytes && buf.length >= maxBytes),
    }
  } finally {
    if (merged) merged.cleanup()
    release()
  }
}

function httpError(res, url) {
  let detail = ''
  try {
    const body = JSON.parse(res.body.toString('utf8'))
    detail = (body && (body.message || body.error)) || ''
  } catch {
    /* 不是 JSON，只报状态码 */
  }
  const hint = res.status === 403 && /rate limit/i.test(detail)
    ? '（GitHub API 限速：未认证 60 次/小时）'
    : ''
  const error = new Error(`HTTP ${res.status}${detail ? '：' + detail : ''}${hint}  ${url}`)
  error.status = res.status
  return error
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const RETRY_STATUS = new Set([502, 503, 504])
const TRANSIENT_CODE = /^(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|EPIPE)$/

/** 连接抖动和网关侧 5xx 值得重试一次；404、限速这类 4xx 立刻放弃。 */
function isTransient(error) {
  if (!error) return false
  if (RETRY_STATUS.has(error.status)) return true
  const code = (error.cause && error.cause.code) || error.code || ''
  return TRANSIENT_CODE.test(String(code))
}

/** 要 JSON 的请求；抖动重试一次。 */
export async function getJson(url, options = {}) {
  let lastError
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await delay(800)
    try {
      const res = await httpRequest(url, {
        ...options,
        headers: { Accept: 'application/vnd.github+json', ...(options.headers || {}) },
      })
      if (!res.ok) throw httpError(res, url)
      try {
        return JSON.parse(res.body.toString('utf8'))
      } catch {
        throw new Error(`返回的不是 JSON：${url}`)
      }
    } catch (error) {
      lastError = error
      if (attempt > 0 || !isTransient(error)) throw error
    }
  }
  throw lastError || new Error(`请求失败：${url}`)
}

/** 要原始字节的请求（zip、音频前几 KB）。抖动重试一次。 */
export async function getBuffer(url, options = {}) {
  let lastError
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await delay(1000)
    try {
      const res = await httpRequest(url, { ...options, headers: { Accept: '*/*', ...(options.headers || {}) } })
      if (!res.ok) throw httpError(res, url)
      if (res.truncated) throw new Error('响应体超过上限：' + url)
      return res.body
    } catch (error) {
      lastError = error
      if (attempt > 0 || !isTransient(error)) throw error
    }
  }
  throw lastError || new Error(`请求失败：${url}`)
}

/** 把底层错误翻译成一句人话，报告里要用。 */
export function describeError(error) {
  const code = (error && error.cause && error.cause.code) || (error && error.code) || ''
  if (code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'CERT_HAS_EXPIRED') {
    return `TLS 证书链不被信任（${code}）：本机有 TLS 中间人，系统 CA 没能并入`
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '域名解析失败（ENOTFOUND）'
  if (code === 'ECONNREFUSED') return '连接被拒绝（ECONNREFUSED）'
  if (code === 'ECONNRESET') return '连接被重置（ECONNRESET）'
  if (error && error.name === 'AbortError') return '请求超时或被取消'
  return (error && error.message) || String(error)
}

/* ── zip：最小读取，只认中央目录 + stored/deflate，够解 GitHub Release 的包 ── */

const SIG_EOCD = 0x06054b50
const SIG_CEN = 0x02014b50
const SIG_LOC = 0x04034b50
/** 单个条目的解压上限，挡住把宿主内存吃掉的压缩炸弹。 */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024
const MAX_TOTAL_UNCOMPRESSED = 128 * 1024 * 1024
const MAX_ZIP_ENTRIES = 1024

function cjkCount(text) {
  let n = 0
  for (const ch of text) {
    const c = ch.codePointAt(0)
    if (c >= 0x4e00 && c <= 0x9fff) n++
  }
  return n
}

/**
 * 解文件名。GitHub Release 由不同的人在不同系统上打，中文名有两种情况：UTF-8（flag bit 11
 * 置位），或者 Windows 下用 GBK 字节且根本没置位。后者按 UTF-8 硬解会变成「һ��」，所以两种
 * 都解一遍，谁解出来的汉字多算谁对。
 */
function decodeEntryName(raw, flag) {
  if (flag & 0x800) return raw.toString('utf8')
  if (!raw.some((b) => b >= 0x80)) return raw.toString('latin1')
  const asUtf8 = raw.toString('utf8')
  let asGbk = ''
  try {
    asGbk = new TextDecoder('gbk').decode(raw)
  } catch {
    return asUtf8
  }
  return cjkCount(asGbk) > cjkCount(asUtf8) ? asGbk : asUtf8
}

function readCentralEntry(buf, offset) {
  if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== SIG_CEN) return null
  return {
    method: buf.readUInt16LE(offset + 10),
    flag: buf.readUInt16LE(offset + 8),
    compSize: buf.readUInt32LE(offset + 20),
    nameLen: buf.readUInt16LE(offset + 28),
    extraLen: buf.readUInt16LE(offset + 30),
    commentLen: buf.readUInt16LE(offset + 32),
    locOff: buf.readUInt32LE(offset + 42),
    nameStart: offset + 46,
  }
}

function extractEntry(buf, entry, name) {
  if (entry.locOff + 30 > buf.length || buf.readUInt32LE(entry.locOff) !== SIG_LOC) {
    throw new Error('本地文件头损坏：' + name)
  }
  const nameLen = buf.readUInt16LE(entry.locOff + 26)
  const extraLen = buf.readUInt16LE(entry.locOff + 28)
  const dataStart = entry.locOff + 30 + nameLen + extraLen
  if (dataStart + entry.compSize > buf.length) throw new Error('条目数据越界：' + name)
  const raw = buf.subarray(dataStart, dataStart + entry.compSize)
  if (entry.method === 0) return Buffer.from(raw)
  if (entry.method !== 8) throw new Error('不支持的压缩方式 ' + entry.method + '：' + name)
  return inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES })
}

/**
 * 读一个 zip 缓冲区。
 * @param {Buffer} buf
 * @returns {{ name: string, data: Buffer }[]}
 */
export function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('不是有效的 zip：太短')
  const floor = Math.max(0, buf.length - 65557)
  let eocd = -1
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('不是有效的 zip：找不到中央目录结尾')

  const total = buf.readUInt16LE(eocd + 10)
  if (total > MAX_ZIP_ENTRIES) throw new Error('zip 条目过多：' + total)
  const cenOff = buf.readUInt32LE(eocd + 16)
  const out = []
  let totalBytes = 0
  let p = cenOff
  for (let i = 0; i < total; i++) {
    const entry = readCentralEntry(buf, p)
    if (!entry) throw new Error('中央目录损坏，第 ' + (i + 1) + ' 条')
    if (entry.nameStart + entry.nameLen > buf.length) throw new Error('中央目录文件名越界')
    const name = decodeEntryName(buf.subarray(entry.nameStart, entry.nameStart + entry.nameLen), entry.flag)
    p = entry.nameStart + entry.nameLen + entry.extraLen + entry.commentLen
    if (name.endsWith('/')) continue // 目录条目不落盘
    if (name.includes('..') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) continue
    const data = extractEntry(buf, entry, name)
    totalBytes += data.length
    if (totalBytes > MAX_TOTAL_UNCOMPRESSED) throw new Error('zip 解压总量超过上限')
    out.push({ name, data })
  }
  return out
}

/* ── 采集：Release 整包 + 分支根目录，落到 .lx-cache，同时留在内存里给探针用 ── */

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/** 按名取文件，把 zip 内的 `V261208/优质/xxx.js` 拆成 group + 文件名。 */
function describeEntry(entryName) {
  const parts = entryName.replace(/\\/g, '/').split('/')
  return { file: parts[parts.length - 1], group: parts.length >= 3 ? parts[1] : '' }
}

/** 从脚本自己的注释头读 @name / @version / @author / @description / @homepage。 */
export function readScriptMeta(text) {
  const head = text.slice(0, 2000)
  const pick = (key) => {
    const m = head.match(new RegExp('@' + key + '\\s+([^\\n\\r*]+)'))
    return m ? m[1].trim() : ''
  }
  return {
    name: pick('name'),
    version: pick('version'),
    author: pick('author'),
    description: pick('description'),
    homepage: pick('homepage'),
  }
}

function scriptRecord({ src, release, group, file, target, buf }) {
  return {
    source: src.key,
    sourceLabel: src.label,
    release,
    group,
    file,
    path: target,
    bytes: buf.length,
    sha256: sha256(buf),
    meta: readScriptMeta(buf.toString('utf8')),
  }
}

async function collectRelease(src, cacheDir, log) {
  const meta = await getJson(`${API_BASE}/repos/${src.owner}/${src.repo}/releases/latest`)
  const tag = meta.tag_name || meta.name || 'latest'
  const asset = (meta.assets || []).find((a) => /\.zip$/i.test(a.name)) || (meta.assets || [])[0]
  if (!asset) throw new Error(`${src.key}：最新 Release ${tag} 里没有可下载的资产`)
  log?.(`${src.repo} 最新 Release：${tag}（${asset.name}，${(asset.size / 1024).toFixed(0)} KB）`)

  if (Number(asset.size) > MAX_ARCHIVE_BYTES) throw new Error(`${src.key}：压缩包超过 64 MB 上限`)
  const buf = await getBuffer(asset.browser_download_url, { timeout: 120000, maxBytes: MAX_ARCHIVE_BYTES })
  await writeFile(path.join(cacheDir, asset.name), buf)

  const dir = path.join(cacheDir, tag)
  await mkdir(dir, { recursive: true })
  const entries = readZip(buf).filter((e) => /\.js$/i.test(e.name))
  const scripts = await mapLimit(entries, 16, async (entry) => {
    const { file, group } = describeEntry(entry.name)
    const target = path.join(dir, group || '_', file)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, entry.data)
    return scriptRecord({ src, release: tag, group, file, target, buf: entry.data })
  })

  log?.(`${src.repo}：解出 ${scripts.length} 个音源脚本 → ${dir}`)
  return { tag, scripts }
}

async function collectBranch(src, cacheDir, log) {
  // 先拿默认分支与最后一次提交，用提交 sha 当版本号，保证「同一个快照」可复现
  const info = await getJson(`${API_BASE}/repos/${src.owner}/${src.repo}`)
  const branch = info.default_branch || 'master'
  const commits = await getJson(`${API_BASE}/repos/${src.owner}/${src.repo}/commits?per_page=1&sha=${encodeURIComponent(branch)}`)
  const sha = (commits[0] && commits[0].sha) || ''
  const tag = sha ? sha.slice(0, 7) : branch
  log?.(`${src.repo}：没有 Release，取 ${branch} 分支最后一次提交 ${tag}`)

  const list = await getJson(`${API_BASE}/repos/${src.owner}/${src.repo}/contents/?ref=${encodeURIComponent(branch)}`)
  const files = (Array.isArray(list) ? list : []).filter((f) => f.type === 'file' && /\.js$/i.test(f.name))
  if (!files.length) throw new Error(`${src.key}：${branch} 根目录没有 js`)

  const dir = path.join(cacheDir, `${src.repo}-${tag}`)
  await mkdir(dir, { recursive: true })
  const scripts = await mapLimit(files, 4, async (f) => {
    const file = path.basename(String(f.name || ''))
    if (!file || !/\.js$/i.test(file) || file === '.' || file === '..') throw new Error('非法脚本文件名')
    // 始终用本次提交 sha 定址，不用 API 给的 download_url（分支名会移动，链接也可能指向别处）。
    const revision = sha || branch
    const url = `${RAW_BASE}/${src.owner}/${src.repo}/${encodeURIComponent(revision)}/${encodeURIComponent(file)}`
    const buf = await getBuffer(url, { timeout: 60000, maxBytes: MAX_SCRIPT_BYTES })
    const target = path.join(dir, file)
    await writeFile(target, buf)
    return scriptRecord({ src, release: tag, group: '', file, target, buf })
  })

  log?.(`${src.repo}：取到 ${scripts.length} 个音源脚本 → ${dir}`)
  return { tag, scripts }
}

/**
 * 采集全部来源。单个源失败只记进 failures，不影响另一个源。
 * @param {{ cacheDir: string, sources?: any[], log?: (msg: string) => void }} options
 */
export async function collect({ cacheDir, sources = DEFAULT_SOURCES, log } = {}) {
  if (!cacheDir) throw new Error('collect 需要 cacheDir')
  await mkdir(cacheDir, { recursive: true })
  const scripts = []
  const releases = {}
  const failures = []
  for (const src of sources) {
    try {
      const result = src.kind === 'release'
        ? await collectRelease(src, cacheDir, log)
        : await collectBranch(src, cacheDir, log)
      releases[src.key] = { tag: result.tag, count: result.scripts.length }
      scripts.push(...result.scripts)
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      failures.push({ source: src.key, message })
      log?.(`采集失败 ${src.key}：${message}`)
    }
  }
  return { scripts, releases, failures }
}

/** 扫一遍缓存目录，把上次落下的脚本重新捡起来（noFetch 或者网络不通时用）。 */
async function reuseCache(cacheDir) {
  const out = []
  let dirs = []
  try {
    dirs = await readdir(cacheDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue
    const stack = [path.join(cacheDir, d.name)]
    while (stack.length) {
      const cur = stack.pop()
      for (const e of await readdir(cur, { withFileTypes: true })) {
        const full = path.join(cur, e.name)
        if (e.isDirectory()) { stack.push(full); continue }
        if (!/\.js$/i.test(e.name)) continue
        const buf = await readFile(full)
        out.push({
          source: 'cache',
          sourceLabel: '本地缓存',
          release: d.name,
          group: path.basename(path.dirname(full)) === d.name ? '' : path.basename(path.dirname(full)),
          file: path.basename(full),
          path: full,
          bytes: buf.length,
          sha256: sha256(buf),
          meta: readScriptMeta(buf.toString('utf8')),
        })
      }
    }
  }
  return out
}

/**
 * 用缓存拼出与 collect 同形的结果，版本号从缓存目录名还原：
 * V261208 → lxmusic@V261208，LX-source-95b836e → lxsource@95b836e。
 */
export async function collectFromCache(cacheDir, log) {
  const scripts = await reuseCache(cacheDir)
  const releases = {}
  for (const s of scripts) {
    const key = /^LX-source/i.test(s.release) ? 'lxsource' : 'lxmusic'
    const tag = s.release.replace(/^LX-source-/i, '')
    if (!releases[key]) releases[key] = { tag, count: 0 }
    releases[key].count++
  }
  log?.(`跳过采集，复用缓存 ${scripts.length} 个脚本`)
  return { scripts, releases, failures: [] }
}
