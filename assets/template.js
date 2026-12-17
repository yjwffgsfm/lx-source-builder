/*!
 * @name 我的音源
 * @description 并发竞速 + 音质降档 + 直链缓存 + 失败冷却
 * @version 0.0.0
 * @author lx-source-builder
 * @homepage https://lxmusic.toside.cn/desktop/custom-source
 */
const { EVENT_NAMES, request, on, send, env, version } = globalThis.lx

// 免费后端普遍「要么秒回、要么 4 秒以上才承认自己不行」，8 秒超时只是让人干等。
// 宽一点并行、短一点超时：失败的后端更快出局，能用的后端不用排在它后面等。
const CONFIG = {
  raceWidth: 4, timeout: 5000, totalTimeout: 9000,
  // 直链带签名，20 分钟早就过期了；缓存活太久等于把坏链反复喂给播放器
  cacheTtl: 8 * 60 * 1000, cacheMax: 300,
  failThreshold: 2, cooldown: 5 * 60 * 1000,
  probeLink: true, probeTimeout: 4000, minKbps: 40,
  tiers: null, debug: false,
}
// 允许外部（LX 设置 / 控制台）覆盖，不用改文件
const OVERRIDE = (typeof globalThis.__MUSIC_SOURCE_CONFIG__ === 'object' && globalThis.__MUSIC_SOURCE_CONFIG__) || null
if (OVERRIDE) Object.keys(OVERRIDE).forEach(k => { if (OVERRIDE[k] !== undefined) CONFIG[k] = OVERRIDE[k] })

// 服务器表（只留活的）
const SERVERS = {
}
// 卡密集中放这里；留空 = 相关后端自动跳过
const KEYS = {
}
// 后端清单：id 唯一名字 / adapter 取链姿势 / platforms 支持平台 / quality 音质参数映射 /
// pick 从响应里抠 URL 的字段路径 / req { path, method, query, body, form, headers, key }
const BACKENDS = [
]
// 平台与音质
const PLATFORMS = {
  wy: { name: '网易云音乐', idFields: ['songmid', 'id', 'songId', 'hash'] },
  tx: { name: 'QQ音乐', idFields: ['songmid', 'id', 'strMediaMid', 'mediaId', 'hash'] },
  kw: { name: '酷我音乐', idFields: ['rid', 'musicrid', 'songmid', 'id', 'hash'] },
  kg: { name: '酷狗音乐', idFields: ['hash', 'songmid', 'id', 'FileHash', 'HQFileHash', 'SQFileHash'] },
  mg: { name: '咪咕音乐', idFields: ['copyrightId', 'songmid', 'id', 'songId'] },
}
// LX 只认这四个；其余一律映射（很多脚本在这里自造名字导致被客户端过滤）
const LX_QUALITY = ['128k', '320k', 'flac', 'flac24bit']
const QUALITY_CHAIN = {
  flac24bit: ['flac24bit', 'flac', '320k', '128k'], flac: ['flac', '320k', '128k'],
  '320k': ['320k', '128k'], '128k': ['128k'],
}
// 默认梯队：梯队内并发，梯队间按顺序
const DEFAULT_TIERS = {
}

// 工具（全程手写，不依赖 URL/Buffer/fetch，移动版也能跑）
const log = (...a) => { if (!CONFIG.debug) return; try { console.log('[我的音源]', ...a) } catch (e) {} }
const isHttp = (v) => typeof v === 'string' && /^https?:\/\//i.test(v.trim())
// 加密音频没有解密中转时播放器放不出来，必须当失败
const isEncrypted = (v) => /\.(mflac|mgg|kgm|kwm|ncm|qmc[0-9]?|tm[0-9]?)(\?|$)/i.test(String(v))
// 酷我免费试听：`?bitrate$32&format$aac`，或者车载 CDN 直接给个裸 aac；能播但码率只有 32k
const isLowQuality = (v) => {
  const s = String(v)
  if (/[?&]bitrate\$(16|24|32|48)(&|$)/i.test(s)) return true
  return /\.aac(\?|$)/i.test(s) && /^https?:\/\/([^/]*\.)?kuwo\.cn/i.test(s)
}
const qs = (obj) => Object.keys(obj)
  .filter(k => obj[k] !== undefined && obj[k] !== null && obj[k] !== '')
  .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k])).join('&')
const getPath = (obj, path) => {
  const parts = String(path).split('.')
  let cur = obj
  for (let i = 0; i < parts.length; i++) {
    if (cur === null || cur === undefined) return undefined
    cur = cur[parts[i]]
  }
  return cur
}
// 酷我 convert_url2 返回的是 key=value 换行文本
const parseKv = (text) => {
  const out = {}
  String(text).split(/\r?\n/).forEach(line => {
    const i = line.indexOf('=')
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  })
  return out
}
const parseBody = (raw) => {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return { url: String(raw || '') }
  const t = raw.trim()
  if (t.charAt(0) === '{' || t.charAt(0) === '[') {
    try { return JSON.parse(t) } catch (e) { /* 落到下面 */ }
  }
  if (t.indexOf('http') === 0) return { url: t }
  if (/^[A-Za-z_]+\s*=/.test(t)) return parseKv(t)
  const m = t.match(/https?:\/\/[^\s"'<>\\]+/)
  return m ? { url: m[0] } : { raw: t }
}
const pickUrl = (body, pick) => {
  const paths = Array.isArray(pick) ? pick : ['url']
  for (let i = 0; i < paths.length; i++) {
    const v = getPath(body, paths[i])
    if (isHttp(v)) return String(v).trim()
  }
  return ''
}
const pickId = (platform, info) => {
  const fields = PLATFORMS[platform].idFields
  const scan = (src) => {
    for (let i = 0; i < fields.length; i++) {
      const v = src[fields[i]]
      if (v !== undefined && v !== null && String(v).trim()) return String(v).trim().replace(/^MUSIC_/, '')
    }
    return ''
  }
  const own = scan(info)
  if (own) return own
  return info.meta && typeof info.meta === 'object' ? scan(info.meta) : ''
}

// 网络层：统一成 Promise，超时 + 取消，body 两个位置都取
const http = (url, opts) => new Promise((resolve, reject) => {
  const o = opts || {}
  const timeout = o.timeout || CONFIG.timeout
  let settled = false
  let cancel = null
  const timer = setTimeout(() => {
    if (settled) return
    settled = true
    try { if (typeof cancel === 'function') cancel() } catch (e) {}
    reject(new Error('超时 ' + timeout + 'ms'))
  }, timeout)
  const headers = Object.assign({
    'Accept': 'application/json,text/plain,*/*',
    'User-Agent': env ? ('lx-music-' + env + '/' + (version || '')) : 'lx-music-request',
  }, o.headers || {})
  const reqOpts = { method: o.method || 'GET', headers, timeout }
  if (o.body !== undefined) reqOpts.body = o.body
  try {
    cancel = request(url, reqOpts, (err, resp, body) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) return reject(err instanceof Error ? err : new Error(String(err)))
      // 有的宿主把 body 放 resp.body，有的放第三个参数
      const raw = (resp && resp.body !== undefined && resp.body !== null) ? resp.body : body
      resolve({
        statusCode: (resp && (resp.statusCode || resp.status)) || 0,
        headers: (resp && resp.headers) || {},
        body: parseBody(raw), raw,
      })
    })
  } catch (e) {
    if (!settled) { settled = true; clearTimeout(timer); reject(e) }
  }
})

/**
 * 直链预检：后端「给了个 http 链接」不等于「这首歌能播」。
 * 版权受限返回 403、签名过期、15 秒试听片段 —— 播放器统一报「加载失败」，而产物
 * 还以为拿到了好链，甚至把它缓存起来反复喂。这里真去要 256 字节：状态码、类型、
 * 按总长度估的码率都过一遍，不过就换下一个后端。
 */
const AUDIO_TYPE = /^(audio\/|application\/(ogg|octet-stream|x-|flac)|binary\/octet-stream)/i
const probeUrl = async (url, interval) => {
  const r = await http(url, { headers: { Range: 'bytes=0-255' }, timeout: CONFIG.probeTimeout })
  if (r.statusCode !== 200 && r.statusCode !== 206) throw new Error('HTTP ' + r.statusCode)
  const ct = String(r.headers['content-type'] || r.headers['Content-Type'] || '')
  if (ct && !AUDIO_TYPE.test(ct) && !/(mp3|flac|ogg|m4a|aac|wav|ape|wma)/i.test(ct)) {
    throw new Error('不是音频：' + ct.slice(0, 24))
  }
  const total = Number((String(r.headers['content-range'] || '').match(/\/(\d+)\s*$/) || [])[1] || 0)
  const secs = Number(interval) || 0
  // 一首五分钟的歌只给几百 KB：那是试听片段，播到一半就断
  if (total && secs > 0) {
    const kbps = Math.round(total * 8 / secs / 1000)
    if (kbps > 0 && kbps < CONFIG.minKbps) throw new Error('试听片段 ' + kbps + 'kbps')
  }
  return true
}

// 适配器：把一条 BACKENDS 配置执行成一条直链
const fill = (tpl, vars) => {
  if (typeof tpl !== 'string') return tpl
  return tpl.replace(/<(\w+)>/g, (m, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])))
}
const fillDeep = (v, vars) => {
  if (typeof v === 'string') return fill(v, vars)
  if (Array.isArray(v)) return v.map(x => fillDeep(x, vars))
  if (v && typeof v === 'object') {
    const o = {}
    Object.keys(v).forEach(k => { o[k] = fillDeep(v[k], vars) })
    return o
  }
  return v
}
const QUALITY_RANK = ['flac24bit', 'flac', '320k', '128k']
/**
 * 这个后端在「用户要的音质」下该用哪个参数值。
 * 只认 flac 的后端不该在 320k 请求里被整队过滤掉 —— 给个更高的音质用户不亏，
 * 反而是「这个平台所有后端都只写了 flac，于是 320k 一首也放不出来」。
 */
const qualityParam = (be, quality) => {
  if (!be.quality) return quality
  if (be.quality[quality] !== undefined) return be.quality[quality]
  const keys = QUALITY_RANK.filter(k => be.quality[k] !== undefined)
  if (!keys.length) return undefined
  const want = QUALITY_RANK.indexOf(quality)
  const better = keys.filter(k => QUALITY_RANK.indexOf(k) <= want)
  return be.quality[better.length ? better[0] : keys[0]]
}
const buildVars = (be, platform, info, quality) => {
  const q = qualityParam(be, quality)
  if (be.quality && q === undefined) throw new Error(be.id + ' 不支持 ' + quality)
  const keyName = be.req && be.req.key
  const keyVal = keyName ? (KEYS[keyName] || '') : ''
  if (keyName && !keyVal && !be.optionalKey) throw new Error(be.id + ' 缺少卡密')
  return {
    id: pickId(platform, info), hash: info.hash || info.songmid || info.id || '',
    name: info.name || info.songName || '', singer: info.singer || info.artist || '',
    albumName: info.albumName || info.album || '', interval: info.interval || '',
    source: (be.sourceMap && be.sourceMap[platform]) || platform,
    quality: q, format: (be.qualityFormat && be.qualityFormat[quality]) || 'mp3',
    key: keyVal, token: '',
  }
}
const runTemplate = async (be, platform, info, quality, remain) => {
  const vars = buildVars(be, platform, info, quality)
  if (!be.req.query && !be.req.body) throw new Error(be.id + ' 配置错误')
  if (vars.id === '' && !(be.req.query && (be.req.query.name || be.req.query.mainHash))) {
    throw new Error(be.id + ' 缺少歌曲ID')
  }
  const base = SERVERS[be.id] || ''
  const url = (base + (be.req.path || '')) + (be.req.query ? '?' + qs(fillDeep(be.req.query, vars)) : '')
  const headers = fillDeep(be.req.headers || {}, vars)
  const opts = { method: be.req.method || 'GET', headers }
  // 梯队总预算剩下的时间就是这一条的预算，别让一个慢后端吃掉整轮
  if (remain && remain > 0) opts.timeout = Math.max(remain, 1000)
  if (be.req.body) {
    if (be.req.form) {
      opts.body = qs(fillDeep(be.req.body, vars))
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
    } else {
      opts.body = JSON.stringify(fillDeep(be.req.body, vars))
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
    }
  }
  const resp = await http(url, opts)
  if (resp.statusCode >= 400) throw new Error(be.id + ' HTTP ' + resp.statusCode)
  // 有的接口 302 到音频，body 是空的
  const loc = resp.headers.location || resp.headers.Location
  if (isHttp(loc)) return String(loc).trim()
  const url2 = pickUrl(resp.body, be.pick)
  if (!url2) {
    const msg = (resp.body && (resp.body.msg || resp.body.message)) || ''
    throw new Error(be.id + ' 无直链' + (msg ? '：' + msg : ''))
  }
  if (isEncrypted(url2) && !be.rawRelay) throw new Error(be.id + ' 返回加密音频')
  return url2
}
const ADAPTERS = { template: runTemplate }

// 引擎：缓存 → 竞速 → 体检 → 降档 → 记账
const cache = new Map()
const health = new Map()   // id -> { fails, until }
const cacheGet = (k) => {
  const hit = cache.get(k)
  if (!hit) return ''
  if (Date.now() - hit.t > CONFIG.cacheTtl) { cache.delete(k); return '' }
  return hit.url
}
const cacheSet = (k, url) => {
  if (cache.size >= CONFIG.cacheMax) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(k, { url, t: Date.now() })
}
const stateOf = (id) => {
  if (!health.has(id)) health.set(id, { fails: 0, until: 0 })
  return health.get(id)
}
const noteOk = (id) => { const s = stateOf(id); s.fails = 0; s.until = 0 }
const noteFail = (id) => {
  const s = stateOf(id)
  s.fails++
  if (s.fails >= CONFIG.failThreshold) s.until = Date.now() + CONFIG.cooldown
}
const getBackend = (id) => {
  for (let i = 0; i < BACKENDS.length; i++) if (BACKENDS[i].id === id) return BACKENDS[i]
  return null
}
const available = (id) => {
  const be = getBackend(id)
  if (be && be.disabled) return false
  return stateOf(id).until <= Date.now()
}

// 梯队内并发，谁先成功用谁
const raceOne = (list, platform, info, quality, deadline) => new Promise((resolve, reject) => {
  if (!list.length) return reject(new Error('空梯队'))
  let index = 0, pending = 0, done = false
  let low = ''
  const errors = []
  const next = () => {
    if (done) return
    if (index < list.length) return launch()
    if (!pending) {
      done = true
      // 只剩试听片段也比「什么都没有」强，但只能是最后手段
      if (low) return resolve(low)
      reject(new Error(errors.join(' | ') || '全部失败'))
    }
  }
  const launch = () => {
    while (pending < CONFIG.raceWidth && index < list.length) {
      const be = list[index++]
      pending++
      const run = ADAPTERS[be.adapter] || runTemplate
      // 一个后端出局（无效 / 试听 / 预检不过）：记一笔，让下一个补位。
      // soft = 这首歌本身拿不到好链（无版权、纯试听），不是后端坏了，别让它进冷却 ——
      // 否则一次集体失败会把整个平台关掉五分钟，用户会以为「一直失败」。
      const out = (msg, soft) => {
        pending--
        if (done) return
        if (!soft) noteFail(be.id)
        errors.push(be.id + ': ' + msg)
        next()
      }
      Promise.resolve().then(() => run(be, platform, info, quality, deadline - Date.now()))
        .then(async url => {
          if (done) { pending--; return }
          if (!isHttp(url) || isEncrypted(url)) return out('无效直链')
          if (isLowQuality(url)) {
            try {
              if (CONFIG.probeLink) await probeUrl(url, info.interval)
              low = low || url
              return out('试听片段（留作兜底）', true)
            } catch (e) { return out('低质且取不到', true) }
          }
          // 真正的判定在这里：链接能不能播出声音，比「后端说成功」可靠
          if (CONFIG.probeLink) {
            try {
              await probeUrl(url, info.interval)
            } catch (e) {
              const msg = (e && e.message) || '预检失败'
              return out(msg, /试听片段|HTTP 40[34]/.test(msg))
            }
          }
          if (done) { pending--; return }
          pending--
          done = true
          noteOk(be.id)
          resolve(url)
        })
        .catch(err => out((err && err.message) || err))
    }
  }
  launch()
})

const resolveOne = async (platform, info, quality, tiers) => {
  const deadline = Date.now() + CONFIG.totalTimeout
  const errors = []
  for (let t = 0; t < tiers.length; t++) {
    const list = tiers[t].map(getBackend).filter(Boolean)
      .filter(be => be.platforms.indexOf(platform) !== -1)
      .filter(be => !be.quality || qualityParam(be, quality) !== undefined)
      .filter(be => available(be.id))
    if (!list.length) continue
    try {
      return await raceOne(list, platform, info, quality, deadline)
    } catch (e) {
      errors.push('T' + t + ' ' + ((e && e.message) || e))
    }
  }
  throw new Error(errors.join(' || ') || '没有可用后端')
}

const getMusicUrl = async (platform, info, wantQuality) => {
  const chain = QUALITY_CHAIN[wantQuality] || ['320k', '128k']
  const id = pickId(platform, info)
  const tiers = (CONFIG.tiers && CONFIG.tiers[platform]) || DEFAULT_TIERS[platform] || []
  const disabled = CONFIG.disabled || []
  const errors = []
  for (let i = 0; i < chain.length; i++) {
    const quality = chain[i]
    const ck = platform + ':' + (id || info.name || '') + ':' + quality
    const hit = cacheGet(ck)
    if (hit) { log('缓存命中', ck); return hit }
    const usableTiers = tiers.map(tier => tier.filter(x => disabled.indexOf(x) === -1))
    if (!usableTiers.some(tier => tier.length)) {
      errors.push(quality + ': 梯队里没有可用后端')
      continue
    }
    try {
      const url = await resolveOne(platform, info, quality, usableTiers)
      // 中转链的后缀未必反映真实格式，这里不按后缀强校验
      if (quality !== wantQuality) log('降档', wantQuality, '→', quality)
      cacheSet(ck, url)
      return url
    } catch (e) {
      errors.push(quality + ': ' + ((e && e.message) || e))
    }
  }
  throw new Error('全部失败 → ' + errors.join(' || '))
}

// 协议层
on(EVENT_NAMES.request, (params) => {
  try {
    const p = params || {}
    const info = p.info || {}
    if (p.action !== 'musicUrl') return Promise.reject('不支持的操作: ' + p.action)
    if (!PLATFORMS[p.source]) return Promise.reject('不支持的平台: ' + p.source)
    if (!info.musicInfo) return Promise.reject('缺少 musicInfo')
    return getMusicUrl(p.source, info.musicInfo, info.type || '128k')
      .then(url => Promise.resolve(url))
      .catch(e => Promise.reject((e && e.message) || e))
  } catch (e) {
    return Promise.reject((e && e.message) || e)
  }
})

const sources = {}
Object.keys(PLATFORMS).forEach(p => {
  if (!BACKENDS.some(be => be.platforms.indexOf(p) !== -1)) return
  sources[p] = { name: PLATFORMS[p].name, type: 'music', actions: ['musicUrl'], qualitys: LX_QUALITY }
})
// 注意：不要在 send() 返回值上做任何事 —— 它返回 Promise
send(EVENT_NAMES.inited, { openDevTools: !!CONFIG.debug, sources })
log('就绪：平台', Object.keys(sources).join(','), '后端', BACKENDS.length, '个')
