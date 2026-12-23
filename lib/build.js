/**
 * 流水线：采集 → 探针 → 测活 → 合成 → 落盘。
 *
 * 探针并发跑（脚本之间并发，脚本内部按 slot 并发），测活单独一小把并发；全局限流统一压住，
 * 不让 80 个脚本乘 4 条曲目一次性打爆同一个出口。
 *
 * 探测结果按「脚本内容 + 测试曲目」落进 `.lx-cache/probe-cache.json`：直链有时效，所以缓存里
 * 只存接口记录，测活永远现场跑；命中缓存的脚本若直链全灭，当轮就重探一次。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { collect, collectFromCache, DEFAULT_SOURCES, describeError, httpRequest, mapLimit, setRequestConcurrency } from './io.js'
import { probeAll, DEFAULT_TRACKS } from './probe.js'

/** 随包发布的内置模版。放在 assets 里，所以插件装到哪儿都能自给自足。 */
const BUNDLED_TEMPLATE = fileURLToPath(new URL('../assets/template.js', import.meta.url))

/**
 * 缓存目录名。以点开头：配置扫描类工具按惯例跳过隐藏目录，
 * 缓存再大也不会被当成用户配置（例如插件市场的 profile 导出备份）。
 */
const CACHE_DIR = '.lx-cache'

/** 缓存落在哪儿：显式指定的优先，否则就落在输出目录下的隐藏目录。 */
const resolveCacheDir = (outDir, explicit) => explicit || path.join(outDir, CACHE_DIR)

/**
 * 模版从哪来，按这个顺序找：
 *   1. 调用方显式指定的 template 参数
 *   2. 输出目录里的「我的音源.js」（用户自己改过引擎就放这儿，优先级高于内置）
 *   3. 插件自带的 assets/template.js
 *
 * 第三级是兜底：工作目录被清理过、换了台机器、头一次跑，都不会因为「模版不见了」直接失败。
 */
async function resolveTemplate(options, outDir, log) {
  if (options.templatePath) {
    return { text: await readFile(options.templatePath, 'utf8'), from: options.templatePath }
  }
  const local = path.join(outDir, '我的音源.js')
  try {
    return { text: await readFile(local, 'utf8'), from: `${local}（目录里的自定义模版）` }
  } catch {
    /* 没有就往下走 */
  }
  const text = await readFile(BUNDLED_TEMPLATE, 'utf8')
  log('没找到外部模版，用插件内置的 assets/template.js')
  return { text, from: '插件内置 assets/template.js' }
}

export function todayString(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}.${m}.${d}`
}

/* ── 测活：一条直链到底是不是「完整的一首歌」 ───────────────────────────── */

/** 只看头部这么多字节就够判断容器与时长；服务器忽略 Range 时也不会拖整首歌。 */
const HEAD_BYTES = 2048
const ENCRYPTED_EXT = /\.(mflac|mgg|kgm|kwm|ncm|qmc[0-9]?|tm[0-9]?)(\?|$)/i
const MPEG1_LAYER3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const MPEG2_LAYER3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }

/** 读 Content-Range: bytes 0-2047/12345678 里的总长度。 */
function totalFromContentRange(value) {
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(String(value || ''))
  return m ? Number(m[1]) : 0
}

function detectFormat(buf) {
  if (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'mp3' // ID3
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3' // 帧同步
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'fLaC') return 'flac'
  if (buf.length >= 8 && buf.toString('latin1', 4, 8) === 'ftyp') return 'm4a'
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'OggS') return 'ogg'
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return 'wav'
  return ''
}

/** ID3v2 头：'ID3' + 版本 2 + flags 1 + syncsafe 长度 4。 */
function id3Size(buf) {
  if (buf.length < 10) return 0
  if (!(buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33)) return 0
  return 10 + (((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f))
}

/** 从 MP3 帧头拿比特率（kbps），失败返回 0。 */
function mp3Bitrate(buf, from) {
  for (let i = from; i + 3 < buf.length; i++) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) continue
    const versionBits = (buf[i + 1] >> 3) & 0x03 // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
    const layerBits = (buf[i + 1] >> 1) & 0x03 // 1=Layer3
    const bitrateIndex = (buf[i + 2] >> 4) & 0x0f
    const rateIndex = (buf[i + 2] >> 2) & 0x03
    if (layerBits !== 1) continue
    if (bitrateIndex === 0 || bitrateIndex === 15) continue
    if (rateIndex === 3) continue
    const bitrate = (versionBits === 3 ? MPEG1_LAYER3 : MPEG2_LAYER3)[bitrateIndex]
    if (bitrate) return bitrate
  }
  return 0
}

/** MP3 时长 = 有效音频字节 × 8 ÷ 比特率。这是估算，但对「整曲 vs 片段」足够（误差来自 VBR）。 */
export function mp3Seconds(buf, totalBytes) {
  const skip = id3Size(buf)
  const bitrate = mp3Bitrate(buf, skip)
  if (!bitrate || !totalBytes) return 0
  return Math.round(((totalBytes - skip) * 8) / (bitrate * 1000))
}

/** FLAC 的 STREAMINFO 里有 exact 总采样数，除采样率就是精确时长。 */
export function flacSeconds(buf) {
  const at = buf.indexOf(Buffer.from('fLaC', 'latin1'))
  if (at < 0) return 0
  const blockStart = at + 4
  if (buf.length < blockStart + 4 + 34) return 0
  if ((buf[blockStart] & 0x7f) !== 0) return 0
  const p = blockStart + 4
  // 10 字节之后是 8 字节：sampleRate(20) channels(3) bps(5) totalSamples(36)
  const sampleRate = (buf[p + 10] << 12) | (buf[p + 11] << 4) | (buf[p + 12] >> 4)
  const totalSamples = (buf[p + 13] & 0x0f) * 2 ** 32
    + ((buf[p + 14] << 24) >>> 0) + (buf[p + 15] << 16) + (buf[p + 16] << 8) + buf[p + 17]
  if (!sampleRate || !totalSamples) return 0
  return Math.round(totalSamples / sampleRate)
}

/** M4A：在头部找 mvhd，version 0 的时长 = duration / timescale。 */
export function m4aSeconds(buf) {
  const at = buf.indexOf(Buffer.from('mvhd', 'latin1'))
  if (at < 0) return 0
  const p = at + 4
  if (buf.length < p + 20) return 0
  if (buf[p] !== 0) return 0
  const timescale = buf.readUInt32BE(p + 12)
  const duration = buf.readUInt32BE(p + 16)
  if (!timescale) return 0
  return Math.round(duration / timescale)
}

/**
 * 检查一条直链。
 * @param {string} url
 * @param {{ minSeconds?: number, timeout?: number, minBytes?: number }} [options]
 */
export async function inspectAudio(url, options = {}) {
  const minSeconds = options.minSeconds || 120
  const out = { url, ok: false, error: '', format: '', contentType: '', bytes: 0, seconds: 0, secondsKnown: false }

  if (ENCRYPTED_EXT.test(url)) {
    out.error = '加密音频容器（LX 无中转放不出来）'
    return out
  }

  let res
  try {
      res = await httpRequest(url, {
        headers: { Range: `bytes=0-${HEAD_BYTES - 1}`, Accept: '*/*' },
        timeout: options.timeout || 15000,
        maxBytes: HEAD_BYTES,
        allowPrivateNetwork: options.allowPrivateNetwork === true,
    })
  } catch (error) {
    out.error = describeError(error)
    return out
  }

  if (res.status >= 400) {
    out.error = `HTTP ${res.status}`
    return out
  }

  const buf = res.body
  out.contentType = String(res.headers.get('content-type') || '')
  // 206 的 content-length 只是这一段，真实体积在 content-range 的尾部
  out.bytes = Number(res.headers.get('content-length') || 0) || 0
  const total = totalFromContentRange(res.headers.get('content-range'))
  if (total) out.bytes = total

  out.format = detectFormat(buf)
  if (!out.format) {
    out.error = '返回的不是音频（也不是认得的声音容器）：' + (out.contentType || '无 Content-Type')
    return out
  }

  if (out.format === 'mp3') out.seconds = mp3Seconds(buf, out.bytes)
  else if (out.format === 'flac') out.seconds = flacSeconds(buf)
  else if (out.format === 'm4a') out.seconds = m4aSeconds(buf)
  out.secondsKnown = out.seconds > 0

  if (out.secondsKnown) {
    if (out.seconds < minSeconds) {
      out.error = `只有 ${out.seconds} 秒，是片段不是整曲（阈值 ${minSeconds} 秒）`
      return out
    }
    out.ok = true
    return out
  }

  // 时长算不出来（OGG/WAV 或 M4A 的 moov 在文件尾）：按体积兜底。
  // 128kbps 的歌 3 分钟也有 2.8 MB，一小段试听通常只有几百 KB。
  if (out.bytes >= (options.minBytes || 1_500_000)) {
    out.ok = true
    return out
  }
  out.error = out.bytes
    ? `算不出时长，且体积只有 ${(out.bytes / 1024).toFixed(0)} KB，疑似片段`
    : '算不出时长，也拿不到文件体积'
  return out
}

/* ── 合成：把通过测活的后端填进模版的四张表 ─────────────────────────────── */

const GROUP_ORDER = { 优质: 0, 良好: 1, 一般: 2, 较差: 3 }
/** LX 只认这五个平台名；脚本里自造的（如 qs）渲染时不收。 */
const LX_PLATFORMS = ['wy', 'tx', 'kw', 'kg', 'mg']
/** 这些 query 参数名通常用来带「音质」。 */
const QUALITY_KEYS = ['level', 'quality', 'br', 'bitrate', 'q', 'soundquality', 'sq', 'rate']
/** 这些通常用来带「歌曲 id」。 */
const ID_KEYS = ['id', 'ids', 'songmid', 'musicid', 'mid', 'rid', 'hash', 'songid', 'sid', 'song_id', 'music_id', 'rid2']
/** 这些通常用来带「卡密 / 授权」。抽到值就挪进 KEYS，URL 里留 <key> 占位。 */
const KEY_KEYS = ['key', 'apikey', 'api_key', 'license', 'token', 'card', 'cardkey', 'auth', 'mkey']
/** 这些通常用来带歌曲本身的信息，可以换成模版变量。 */
const VAR_KEYS = {
  name: '<name>', songname: '<name>', song_name: '<name>', title: '<name>', keyword: '<name>', s: '<name>',
  singer: '<singer>', artist: '<singer>', author: '<singer>',
  album: '<albumName>', albumname: '<albumName>', album_name: '<albumName>',
  interval: '<interval>', duration: '<interval>',
}
/** 从响应里抠 URL 的字段路径（按顺序试）。 */
const PICK_PATHS = ['url', 'data.url', 'data.0.url', 'data.items.0.url', 'music_url', 'data.music_url']

/**
 * 判断一个 URL 是不是「音频文件本身」而不是「取链接口」。有的音源最后会把直链也 GET 一遍
 * （探长度或预热），那个 URL 带 14 位时间戳和签名，20 分钟就过期，绝不能当成可复用的后端基址。
 */
const AUDIO_URL = /\.(mp3|flac|m4a|ogg|wav|aac|ape|wma)(\?|$)/i
const TIMESTAMP_PATH = /\/\d{14}\//
const CDN_HOST = /^https?:\/\/(m\d+|car-er|other\d+|isure)\.[^/]*music\.126\.net/i

function isDirectAudio(url) {
  return AUDIO_URL.test(url) || TIMESTAMP_PATH.test(url) || CDN_HOST.test(url)
}

/** 从一次尝试里挑出「带歌曲 id 的那次请求」，那就是真正的取链接口。 */
function pickSourceRequest(attempt, songmid) {
  const list = (attempt.requests || [])
    .filter((r) => r.status && r.status < 400 && !r.error)
    .filter((r) => !isDirectAudio(r.url))
  if (!list.length) return null
  const withId = list.filter((r) => songmid && r.url.includes(songmid))
  return withId.length ? withId[withId.length - 1] : list[list.length - 1]
}

/**
 * 值里混着测试曲目 id 的也要折成占位：`ids=[1929370348]`、`mainHash=37A8...`、`rid=MUSIC_23928868`
 * 这些 key 名不是 id 系，但值是某一首测试曲目 —— 不折就会写死成那一首，别的歌全拿错。
 */
function foldIdValue(value, knownIds) {
  if (!value || !knownIds || !knownIds.size) return value
  let out = String(value)
  for (const id of knownIds) {
    if (out.includes(id)) out = out.split(id).join('<id>')
  }
  return out
}

/** 这个后端到底认不认「用户点的那首歌」：认就别把固定曲目塞进产物。 */
const TRACK_HINTS = ['<name>', '<singer>']
function consumesTrack(query) {
  for (const v of Object.values(query || {})) {
    if (typeof v !== 'string') continue
    if (v.includes('<id>') || TRACK_HINTS.some((h) => v.includes(h))) return true
  }
  return false
}

/**
 * 把一条真实请求折成模版要的 { base, path, query, qualityMap }。
 * 挑参数靠的是名字约定 —— 各后端五花八门，但九成会用 id / songmid / level / quality 这些词。
 */
export function foldRequest(url, { songmid, quality, method, knownIds } = {}) {
  let u
  try {
    u = new URL(url)
  } catch {
    return null
  }

  // POST 且参数全在 body 里（网易云 eapi 那几个）：body 没记录，折不出可用配置，直接放弃
  const verb = String(method || 'GET').toUpperCase()
  if (verb === 'POST' && !u.search) return null

  const qualityMap = {}
  const query = {}
  let keyParam = ''
  let keyValue = ''
  for (const [k, v] of u.searchParams.entries()) {
    const key = k.toLowerCase()
    if (ID_KEYS.includes(key) && songmid && v === songmid) { query[k] = '<id>'; continue }
    if (QUALITY_KEYS.includes(key) && v) {
      query[k] = '<quality>'
      if (quality) qualityMap[quality] = v
      continue
    }
    if (KEY_KEYS.includes(key) && v && !keyParam) {
      query[k] = '<key>'
      keyParam = k
      keyValue = v
      continue
    }
    if (VAR_KEYS[key]) { query[k] = VAR_KEYS[key]; continue }
    query[k] = foldIdValue(v, knownIds)
  }

  let pathname = u.pathname
  if (songmid && pathname.includes(songmid)) pathname = pathname.split(songmid).join('<id>')
  if (quality && pathname.includes('/' + quality)) pathname = pathname.split('/' + quality).join('/<quality>')
  return { base: u.origin, path: pathname, query, qualityMap, keyParam, keyValue, method: verb }
}

function makeId(base, platform, index) {
  let host = ''
  try {
    host = new URL(base).hostname.replace(/^www\./, '').replace(/\./g, '_')
  } catch {
    host = 'backend'
  }
  const clean = host.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 22) || 'backend'
  return `${/^\d/.test(clean) ? 'b' + clean : clean}_${platform}_${index}`
}

/**
 * 一个探测结果里，每个成功的平台各生成一条后端。
 *
 * 同一个「基址 + 路径 + 参数 + 平台」只留一条：重复后端在 LX 里只会多排一次队，纯粹拖慢首播。
 * 留哪一条？留测试曲目通过率最高的那条。
 */
export function backendsFromProbes(probes) {
  // 所有测过的曲目 id：折叠时要把「写死成某一首」的参数也认出来
  const knownIds = new Set()
  for (const probe of probes) {
    for (const a of probe.attempts || []) {
      const id = a.track && String(a.track)
      if (id && id.length >= 6) knownIds.add(id)
    }
  }
  const picked = new Map()
  for (const probe of probes) {
    // 每个平台配了几首、过了几首 —— 单首过和两首过，可信度不一样
    const stat = {}
    for (const a of probe.attempts || []) {
      if (a.skipped) continue
      if (!stat[a.platform]) stat[a.platform] = { passed: 0, total: 0 }
      stat[a.platform].total++
      if (a.ok) stat[a.platform].passed++
    }

    for (const attempt of probe.attempts || []) {
      if (!attempt.ok || attempt.skipped) continue
      if (!LX_PLATFORMS.includes(attempt.platform)) continue
      const sourceRequest = pickSourceRequest(attempt, attempt.track)
      if (!sourceRequest) continue

      const folded = foldRequest(sourceRequest.url, { songmid: attempt.track, quality: attempt.quality, method: sourceRequest.method, knownIds })
      // 只收 GET：POST 的 body 没记录，折出来的配置发出去大概率是错的
      if (!folded || folded.method !== 'GET') continue
      // 参数里连歌曲 id 都不带：这种后端点任何歌都返回同一首，塞进产物就是「歌不对」
      if (!consumesTrack(folded.query)) continue

      const key = folded.base + '|' + folded.path + '|' + JSON.stringify(folded.query) + '|' + attempt.platform
      const passed = (stat[attempt.platform] || {}).passed || 1
      const total = (stat[attempt.platform] || {}).total || 1
      const prev = picked.get(key)
      if (prev) {
        // 通过率高的先留；通过率一样时，2/2 比 1/1 更可信
        const before = prev.total ? prev.passed / prev.total : 0
        const now = total ? passed / total : 0
        if (before > now || (before === now && prev.passed >= passed)) continue
      }
      picked.set(key, {
        label: probe.file,
        group: probe.group || '',
        source: probe.source || '',
        platform: attempt.platform,
        quality: attempt.quality,
        qualityMap: folded.qualityMap,
        base: folded.base,
        path: folded.path,
        query: folded.query,
        keyParam: folded.keyParam || '',
        keyValue: folded.keyValue || '',
        passed,
        total,
      })
    }
  }

  return [...picked.values()].map((b, index) => ({ id: makeId(b.base, b.platform, index), ...b }))
}

/** 工具结果的结构化失败形态：字段齐全，调用方不用判空。 */
const emptyResult = (message) => ({
  ok: false, message, date: '', template: '', outFile: '', reportFile: '',
  total: 0, alive: 0, platforms: [], backends: [],
})

const js = (value) => JSON.stringify(value)

/** 每行塞几条：产物是给 LX 读的机器文件，一行一条会让四张表占掉几百行。 */
const chunk = (lines, perRow) => {
  const rows = []
  for (let i = 0; i < lines.length; i += perRow) rows.push('  ' + lines.slice(i, i + perRow).join(' '))
  return rows
}

function renderServers(backends) {
  return `{\n${chunk(backends.map((b) => `${js(b.id)}: ${js(b.base)},`), 4).join('\n')}\n}`
}

// 值来自脚本里的明文配置；抽不到卡密的后端会被模版按 req.key 自动跳过
function renderKeys(backends) {
  const lines = []
  for (const b of backends) {
    if (!b.keyValue) continue
    lines.push(`${js(b.id)}: ${js(b.keyValue)},`)
  }
  if (!lines.length) return `{\n  // 没从音源脚本里抽到卡密。需要卡密的后端会被模版自动跳过；\n  // 自己有时往这里按后端 id 补一条即可\n}`
  return `{\n${chunk(lines, 4).join('\n')}\n}`
}

/**
 * 一个后端一条紧凑 JSON，每行两条。
 * pick 是通用的一组字段路径（含 `data.url` 这类嵌套形态），逐条写上，产物自己就能解释。
 */
function renderBackends(backends) {
  const lines = backends.map((b) => {
    const entry = { id: b.id, adapter: 'template', platforms: [b.platform], req: { path: b.path, query: b.query } }
    if (b.keyValue) entry.req.key = b.id
    if (Object.keys(b.qualityMap || {}).length) entry.quality = b.qualityMap
    entry.pick = PICK_PATHS
    return JSON.stringify(entry) + ','
  })
  return `[\n${chunk(lines, 2).join('\n')}\n]`
}

function renderTiers(backends) {
  const byPlatform = {}
  for (const b of backends) {
    if (!byPlatform[b.platform]) byPlatform[b.platform] = []
    byPlatform[b.platform].push(b)
  }
  const lines = []
  for (const platform of Object.keys(byPlatform)) {
    // 先按「测试曲目通过率」排：2/2 的进第一梯队，1/2 的沉到最后。
    // 顺序直接决定用户点播放时先问谁 —— 半吊子后端排前面，每首歌都要白等一个超时。
    const ratio = (x) => (x.total ? x.passed / x.total : 0)
    const list = byPlatform[platform].slice().sort((a, b) => {
      const ra = ratio(a)
      const rb = ratio(b)
      if (ra !== rb) return rb - ra
      return (GROUP_ORDER[a.group] ?? 9) - (GROUP_ORDER[b.group] ?? 9) || a.id.localeCompare(b.id)
    })
    const tiers = []
    for (let i = 0; i < list.length; i += 4) tiers.push(list.slice(i, i + 4).map((x) => js(x.id)))
    lines.push(`  ${platform}: [${tiers.map((t) => `[${t.join(', ')}]`).join(', ')}],`)
  }
  return `{\n${lines.join('\n')}\n}`
}

function renderHeader({ name, date, releases, alive, total }) {
  const src = Object.entries(releases || {}).map(([k, v]) => `${k}@${v.tag}`).join(' / ') || '未知'
  return `/*!
 * @name ${name}
 * @description 自动合成：从 ${src} 采集 ${total} 个音源脚本，实测筛出 ${alive} 个可用后端；并发竞速 + 音质降档 + 缓存 + 失败冷却
 * @version ${date}
 * @author lx-source-builder
 * @homepage https://lxmusic.toside.cn/desktop/custom-source
 */`
}

/** 跳过字符串字面量，返回收尾引号的下标。 */
function skipString(text, start) {
  const quote = text[start]
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\') { i++; continue }
    if (ch === quote) return i
    if (quote !== '`' && ch === '\n') return i
  }
  return text.length
}

/** 从 open 处的括号出发找配平的收尾括号；字符串与注释里的括号不算。 */
function findMatchingBrace(text, start, open, close) {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === '`') { i = skipString(text, i); continue }
    if (ch === '/' && text[i + 1] === '/') {
      const lineEnd = text.indexOf('\n', i)
      if (lineEnd < 0) return -1
      i = lineEnd
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const commentEnd = text.indexOf('*/', i + 2)
      if (commentEnd < 0) return -1
      i = commentEnd + 1
      continue
    }
    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** 把 `const NAME = { ... }` 整段换成 render() 的结果。 */
function replaceTable(text, name, open, close, render) {
  // 只认行首的声明，别命中注释里提到的同名写法
  const head = new RegExp(`^const ${name} = `, 'm').exec(text)
  if (!head) throw new Error(`模版里没找到 ${name}`)
  const bodyStart = head.index + head[0].length
  if (text[bodyStart] !== open) throw new Error(`模版里 ${name} 的写法不是 ${open} 开头`)
  const end = findMatchingBrace(text, bodyStart, open, close)
  if (end < 0) throw new Error(`模版里 ${name} 的括号不配平`)
  return text.slice(0, bodyStart) + render() + text.slice(end + 1)
}

/**
 * 用模版文本渲染出新音源。
 * @param {{ templateText: string, backends: any[], name: string, date: string,
 *   releases: object, total: number }} options
 */
export function buildSourceFile({ templateText, backends, name, date, releases, total }) {
  let text = String(templateText)

  const header = renderHeader({ name, date, releases, alive: backends.length, total })
  // 头部可能和模版逐字相同（模版本身就是上一次的产物），所以只判「有没有头注释块」
  const headerRe = /^\/\*![\s\S]*?\*\//
  if (!headerRe.test(text)) throw new Error('模版里没找到头部注释块（/*! ... */）')
  text = text.replace(headerRe, header)

  text = replaceTable(text, 'SERVERS', '{', '}', () => renderServers(backends))
  text = replaceTable(text, 'KEYS', '{', '}', () => renderKeys(backends))
  text = replaceTable(text, 'BACKENDS', '[', ']', () => renderBackends(backends))
  text = replaceTable(text, 'DEFAULT_TIERS', '{', '}', () => renderTiers(backends))
  return `${text}\n`
}

/** 报告是 Markdown 表格，单元格里的换行和竖线会把表格撑破。 */
const cell = (value, max = 80) => String(value == null ? '' : value)
  .replace(/[\r\n]+/g, ' ')
  .replace(/\|/g, '\\|')
  .trim()
  .slice(0, max)

/** 报告：每个源一条，说明测了什么、死在哪。 */
export function buildReportMarkdown({ probes, backends, date, releases, failures }) {
  const lines = ['# 音源合成报告 ' + date, '']
  const src = Object.entries(releases || {}).map(([k, v]) => `${k}（${v.tag}，${v.count} 个脚本）`).join('；') || '无'
  lines.push(`- 采集：${src}`)
  lines.push(`- 探测：${probes.length} 个脚本，产出可用后端 ${backends.length} 条`)
  if (failures && failures.length) {
    lines.push(`- 采集失败：${failures.map((f) => `${f.source}（${cell(f.message)}）`).join('；')}`)
  }
  lines.push('', '## 可用后端', '')
  lines.push('| 后端 | 来源 | 分级 | 平台 | 音质 | 曲目 | 接口 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const b of backends) {
    lines.push(`| ${cell(b.id)} | ${cell(b.label, 40)} | ${cell(b.group || '-')} | ${cell(b.platform)} | ${cell(b.quality)} | ${b.passed}/${b.total} | ${cell(b.base + b.path, 100)} |`)
  }
  lines.push('', '> 「曲目」列是「测试曲目通过数 / 总数」。1/2 表示这个后端只对其中一首出得了整曲。', '')
  lines.push('## 逐个脚本结果', '')
  lines.push('| 脚本 | 分级 | 加载 | 通过平台 | 失败原因 |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const p of probes) {
    const okList = (p.attempts || []).filter((a) => a.ok).map((a) => `${a.platform}/${a.quality}`)
    const errList = (p.attempts || []).filter((a) => !a.ok && !a.skipped).map((a) => `${a.platform}：${cell(a.error, 60)}`)
    const skipped = (p.attempts || []).filter((a) => a.skipped).length
    const reason = p.loaded
      ? [...errList.slice(0, 2), skipped ? `另有 ${skipped} 个平台缺测试曲目` : ''].filter(Boolean).join('；')
      : p.error
    lines.push(`| ${cell(p.file, 40)} | ${cell(p.group || '-')} | ${p.loaded ? 'OK' : '失败'} | ${cell(okList.join('、') || '-')} | ${cell(reason, 120) || '-'} |`)
  }
  lines.push('', '> 「缺测试曲目」表示这个平台没有配置测试曲目 id，没测，不代表它坏了。', '')
  return lines.join('\n')
}

/* ── 探测缓存：只存接口记录，直链有效性永远现场验 ───────────────────────── */

const PROBE_CACHE = 'probe-cache.json'
const CACHE_VERSION = 1
/** 默认 12 小时：音源接口按天变化，缓存跨天没有意义。 */
const DEFAULT_CACHE_TTL = 12 * 60 * 60 * 1000

const fingerprint = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 32)

function tracksFingerprint(tracks) {
  const keys = Object.keys(tracks || {}).sort()
  return JSON.stringify(keys.map((k) => [k, tracks[k]]))
}

function probeCacheKey(script, tracks, options) {
  return fingerprint([
    script.sha256 || script.path || script.file,
    tracksFingerprint(tracks),
    options.tracksPerPlatform || '',
    options.maxRequests || '',
  ].join('|'))
}

const slimProbe = (probe) => ({
  source: probe.source || '',
  group: probe.group || '',
  file: probe.file || '',
  loaded: Boolean(probe.loaded),
  error: probe.error || '',
  platforms: probe.platforms || {},
  attempts: (probe.attempts || []).map((a) => ({
    platform: a.platform,
    quality: a.quality,
    track: a.track,
    ok: Boolean(a.ok),
    skipped: Boolean(a.skipped),
    url: a.url || '',
    error: a.error || '',
    requests: a.requests || [],
  })),
})

async function loadProbeCache(cacheDir) {
  try {
    const parsed = JSON.parse(await readFile(path.join(cacheDir, PROBE_CACHE), 'utf8'))
    if (parsed && parsed.version === CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object') return parsed.entries
  } catch {
    /* 没有、坏了、老版本 —— 都当空缓存重来 */
  }
  return {}
}

async function saveProbeCache(cacheDir, entries, ttl, log) {
  const now = Date.now()
  for (const [key, value] of Object.entries(entries)) {
    if (!value || now - (value.at || 0) > ttl) delete entries[key]
  }
  const target = path.join(cacheDir, PROBE_CACHE)
  try {
    await writeFile(`${target}.tmp`, JSON.stringify({ version: CACHE_VERSION, entries }), 'utf8')
    await rename(`${target}.tmp`, target)
  } catch (error) {
    log('探测缓存写入失败（不影响本次结果）：' + describeError(error))
  }
}

/* ── 流水线 ───────────────────────────────────────────────────────────── */

/** 只留下调用方点名要跑的那几个脚本。 */
function selectScripts(scripts, options, log) {
  let list = scripts
  if (options.only) {
    const needle = String(options.only).toLowerCase()
    list = list.filter((s) => s.file.toLowerCase().includes(needle))
    log(`按 only 过滤到 ${list.length} 个脚本`)
  }
  if (options.limit && list.length > options.limit) {
    list = list.slice(0, options.limit)
    log(`按 limit 截到 ${options.limit} 个脚本`)
  }
  return list
}

function candidatesFrom(probes) {
  const out = []
  for (const probe of probes) {
    for (const attempt of probe.attempts || []) {
      if (attempt.ok && !attempt.skipped && attempt.url) out.push({ probe, attempt })
    }
  }
  return out
}

/** 每条直链都要现场验；单条出错只判它自己死，不中断整批。 */
async function checkCandidates(candidates, options) {
  const minSeconds = options.minSeconds || 120
  const width = Math.max(1, Math.min(options.healthConcurrency || 12, candidates.length))
  await mapLimit(candidates, width, async (item) => {
    try {
      const result = await inspectAudio(item.attempt.url, { minSeconds, allowPrivateNetwork: options.allowPrivateNetwork === true })
      item.attempt.check = result
      if (!result.ok) {
        item.attempt.ok = false
        item.attempt.error = result.error
      } else {
        item.attempt.seconds = result.seconds
        item.attempt.format = result.format
        item.attempt.bytes = result.bytes
      }
    } catch (error) {
      item.attempt.ok = false
      item.attempt.error = describeError(error)
    }
    return item
  })
}

/** @param {object} [options] 见 README「调试参数」；另支持 concurrency / fresh / cacheTtl 等。 */
export async function build(options = {}) {
  return buildInner({ ...options, log: options.log || (() => {}) })
}

async function buildInner(options) {
  const outDir = options.outDir || process.cwd()
  const { log } = options
  // profile 目录是宿主自己的配置区：产物落进去会被 profile 备份当成配置收走。
  if (/[\\/]\.dsh[\\/]profiles[\\/]/i.test(outDir)) {
    log('输出目录在 DSH profile 里：产物会被 profile 备份当成配置，换到普通项目目录更合适。')
  }
  const started = Date.now()
  const date = options.date || todayString(options.now)
  const cacheDir = await resolveCacheDir(outDir, options.cacheDir)
  setRequestConcurrency(options.requestConcurrency || 16)

  const template = await resolveTemplate(options, outDir, log)
  log(`模版：${template.from}`)
  await mkdir(outDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })

  const collected = options.noFetch
    ? await collectFromCache(cacheDir, log)
    : await collect({ cacheDir, sources: options.sources || DEFAULT_SOURCES, log })

  const scripts = selectScripts(collected.scripts, options, log)
  if (!scripts.length) {
    const reasons = (collected.failures || [])
      .map((failure) => `${failure.source}：${failure.message}`)
      .join('；')
    throw new Error(`一个音源脚本都没拿到，检查网络或 ${CACHE_DIR} 目录` + (reasons ? `（${reasons}）` : ''))
  }

  const tracks = options.tracks || DEFAULT_TRACKS
  const probeOptions = {
    tracks,
    concurrency: options.concurrency,
    slotConcurrency: options.slotConcurrency,
    allowPrivateNetwork: options.allowPrivateNetwork === true,
    handlerTimeout: options.handlerTimeout,
    requestTimeout: options.requestTimeout,
    runTimeout: options.runTimeout,
    maxRequests: options.maxRequests,
    tracksPerPlatform: options.tracksPerPlatform,
    fallbackPlatforms: options.fallbackPlatforms,
    log,
  }

  // 缓存命中就跳过池；命中不等于「直链还有效」，下面还要现场验
  const ttl = options.cacheTtl ?? DEFAULT_CACHE_TTL
  const entries = await loadProbeCache(cacheDir)
  const keys = scripts.map((s) => probeCacheKey(s, tracks, options))
  const cached = scripts.map((s, i) => {
    if (options.fresh) return null
    const entry = entries[keys[i]]
    if (!entry || Date.now() - (entry.at || 0) > ttl) return null
    return slimProbe(entry.result || {})
  })
  const hit = cached.filter(Boolean).length
  if (hit) log(`探测缓存命中 ${hit}/${scripts.length} 个脚本`)
  log(hit < scripts.length ? `开始探测 ${scripts.length - hit} 个脚本（并发 ${options.concurrency || '默认'}）` : '全部命中缓存，跳过探测')

  let probes = cached.slice()
  const todo = scripts.filter((_, i) => !cached[i])
  if (todo.length) {
    const fresh = await probeAll(todo, probeOptions)
    let cursor = 0
    probes = probes.map((p) => p || fresh[cursor++])
  }

  for (let i = 0; i < scripts.length; i++) {
    entries[keys[i]] = { at: Date.now(), result: slimProbe(probes[i] || {}) }
  }
  await saveProbeCache(cacheDir, entries, ttl * 2, log)

  // 测活：先验全部，命中缓存却整组失效的再重探一轮
  let candidates = candidatesFrom(probes)
  const cachedTried = probes.map((p, i) => (cached[i]
    ? (p.attempts || []).filter((a) => a.ok && !a.skipped && a.url)
    : null))
  log(`测活：${candidates.length} 条直链`)
  await checkCandidates(candidates, options)

  const stale = []
  for (let i = 0; i < probes.length; i++) {
    if (!cachedTried[i] || !cachedTried[i].length) continue
    if (cachedTried[i].every((a) => a.ok === false)) stale.push(i)
  }
  if (stale.length) {
    log(`缓存里有 ${stale.length} 个脚本的直链全部失效（直链本身有时效），重新探测这些脚本`)
    const redo = await probeAll(stale.map((i) => scripts[i]), probeOptions)
    const known = new Set(candidates.map((c) => c.attempt))
    stale.forEach((index, k) => {
      probes[index] = redo[k]
      entries[keys[index]] = { at: Date.now(), result: slimProbe(redo[k]) }
    })
    await saveProbeCache(cacheDir, entries, ttl * 2, log)
    candidates = candidatesFrom(probes)
    const added = candidates.filter((c) => !known.has(c.attempt))
    if (added.length) await checkCandidates(added, options)
  }

  const aliveCount = candidates.filter((c) => c.attempt.ok).length
  log(`直链可用 ${aliveCount}/${candidates.length}`)

  const backends = backendsFromProbes(probes)
  const outFile = path.join(outDir, `我的音源${date}.js`)
  const reportFile = path.join(outDir, `报告-${date}.md`)
  const report = buildReportMarkdown({ probes, backends, date, releases: collected.releases, failures: collected.failures })
  await writeFile(reportFile, report, 'utf8')

  const elapsed = ((Date.now() - started) / 1000).toFixed(1)
  if (!backends.length) {
    return {
      ...emptyResult(`没有任何后端通过测活，没有生成音源文件（报告里有每个脚本的死因；用时 ${elapsed}s）`),
      date,
      template: template.from,
      reportFile,
      total: scripts.length,
    }
  }

  const content = buildSourceFile({
    templateText: template.text,
    backends,
    name: '我的音源',
    date,
    releases: collected.releases,
    total: scripts.length,
  })
  await writeFile(outFile, content, 'utf8')

  return {
    ok: true,
    date,
    template: template.from,
    outFile,
    reportFile,
    total: scripts.length,
    alive: backends.length,
    platforms: [...new Set(backends.map((b) => b.platform))],
    backends: backends.map((b) => ({
      id: b.id,
      platform: b.platform,
      quality: b.quality,
      group: b.group,
      label: b.label,
      base: b.base + b.path,
    })),
    message: `生成 ${path.basename(outFile)}：${scripts.length} 个脚本里筛出 ${backends.length} 个可用后端（缓存命中 ${hit}，用时 ${elapsed}s）`,
  }
}

/* ── 子进程入口：`node build.js --build` ─────────────────────────────────── */

function startBuildWorker() {
  const [jobPath, resultPath] = process.argv.slice(3)
  // 宿主先退出时管道会断：写失败走 'error' 事件，没人接就是进程级异常
  process.stdout.on('error', () => {})
  const write = async (value) => {
    const tmp = resultPath + '.tmp'
    try {
      await writeFile(tmp, JSON.stringify(value), 'utf8')
      await rename(tmp, resultPath)
    } catch {
      /* 落盘失败时父进程会按「没产出结果」处理 */
    }
  }

  ;(async () => {
    try {
      const job = JSON.parse(await readFile(jobPath, 'utf8'))
      const result = await build({ ...(job.options || {}), log: (message) => process.stdout.write(String(message) + '\n') })
      await write(result)
    } catch (error) {
      await write(emptyResult('生成失败：' + ((error && error.message) || error)))
    }
    // 日志走 stdout 管道：先等它排空，别让最后几行被 exit 截掉
    await new Promise((resolve) => process.stdout.write('', resolve))
    process.exit(0)
  })()
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly && process.argv[2] === '--build') startBuildWorker()
