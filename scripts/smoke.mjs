/**
 * 离线自检：不联网（只用 127.0.0.1 的本地服务）、不写工作区（临时目录放 os.tmpdir）。
 *
 * 覆盖：四张表渲染（含语法可解析性）、请求折叠、MP3/FLAC/M4A 时长解析、zip 中央目录与路径
 * 过滤、vm 沙箱能力采集与原型隔离、常驻探针池（并发/超时/补员）、探测缓存与失效重探。
 *
 * 最后一条隐式断言：脚本里留的 setInterval 如果没被清理，进程不会退出 —— 这个文件跑完能
 * 自然结束，就说明定时器清理生效了。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import { backendsFromProbes, build, buildReportMarkdown, buildSourceFile, flacSeconds, foldRequest, m4aSeconds, mp3Seconds, todayString } from '../lib/build.js'
import { COMMAND_DESCRIPTION, COMMAND_INPUT_HINT, COMMAND_NAME, createBuildCommand, registerBuildCommand, resolveOutDir } from '../lib/command.js'
import { httpRequest, isGithubLocalAccelerator, readZip, setRequestConcurrency } from '../lib/io.js'
import { createPool, probeScript } from '../lib/probe.js'
import { formatSummary, runBuildChild, sessionCwd } from '../lib/runner.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed++
  console.log('  ok  ' + label)
}

const templateText = await readFile(fileURLToPath(new URL('../assets/template.js', import.meta.url)), 'utf8')

const probe = {
  source: 'lxmusic',
  group: '优质',
  file: '澜音.js',
  loaded: true,
  error: '',
  platforms: { wy: ['320k'] },
  attempts: [{
    platform: 'wy',
    quality: '320k',
    track: '259138',
    ok: true,
    url: 'https://cdn.example.com/audio/x.mp3?sign=1',
    requests: [{ url: 'https://api.example.com/api/v1/song/url?id=259138&level=320k&key=abc123', status: 200, method: 'GET' }],
  }],
}

function storedZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.from(content, 'latin1')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    locals.push(local, nameBuf, data)

    const cen = Buffer.alloc(46)
    cen.writeUInt32LE(0x02014b50, 0)
    cen.writeUInt16LE(20, 4)
    cen.writeUInt16LE(20, 6)
    cen.writeUInt16LE(0x800, 8)
    cen.writeUInt16LE(0, 10)
    cen.writeUInt32LE(data.length, 20)
    cen.writeUInt32LE(data.length, 24)
    cen.writeUInt16LE(nameBuf.length, 28)
    cen.writeUInt32LE(offset, 42)
    centrals.push(cen, nameBuf)
    offset += local.length + nameBuf.length + data.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

/** 假音源脚本：报能力、拿 lx.request 取一次接口、返回直链。 */
const fakeScript = (api, delay = 0) => `
const { EVENT_NAMES, on, send, request } = globalThis.lx
send(EVENT_NAMES.inited, { sources: { wy: { type: 'music', qualitys: ['320k'] } } })
on(EVENT_NAMES.request, (p) => new Promise((resolve, reject) => {
  setTimeout(() => {
    request('${api}/api/song?id=' + p.info.musicInfo.songmid + '&level=320k', {}, (err, resp) => {
      if (err) return reject(err)
      try { resolve(JSON.parse(resp.body).url) } catch (e) { reject(e) }
    })
  }, ${delay})
}))
`

/* ── 斜杠指令 ─────────────────────────────────────────────────────────── */

const noopLogger = { info: () => {}, warn: () => {} }
const invocationOf = (rawInput, extra = {}) => ({
  rawInput,
  attachments: [],
  signal: new AbortController().signal,
  agent: { session: { header: { cwd: 'C:\\会话目录' } } },
  ...extra,
})

await check('/lx-source 登记为斜杠指令并带输入提示', () => {
  const seen = []
  const disposer = registerBuildCommand({ commands: { register: (definition) => { seen.push(definition); return () => {} } } }, noopLogger)
  assert.equal(typeof disposer, 'function')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].name, COMMAND_NAME)
  assert.equal(seen[0].name, 'lx-source')
  assert.equal(seen[0].description, COMMAND_DESCRIPTION)
  assert.deepEqual(seen[0].input, { hint: COMMAND_INPUT_HINT })
  assert.equal(typeof seen[0].handler, 'function')
})

await check('/lx-source 默认用会话目录，也接受一个输出目录', async () => {
  const calls = []
  const handler = createBuildCommand(noopLogger, async (options, _logger, signal) => {
    calls.push({ options, signal })
    return { ok: true, message: '生成好了', platforms: ['wy'], outFile: 'O', reportFile: 'R' }
  })
  const first = await handler(invocationOf(''))
  assert.equal(first.kind, 'success')
  assert.equal(calls[0].options.outDir, 'C:\\会话目录')
  assert.equal(first.text, '生成好了\n平台：wy\n音源：O\n报告：R')
  const second = await handler(invocationOf('  D:\\别的目录  '))
  assert.equal(second.kind, 'success')
  assert.equal(calls[1].options.outDir, 'D:\\别的目录')
  assert.ok(calls[1].signal instanceof AbortSignal)
  const third = await handler(invocationOf(' 生成音源 '))
  assert.equal(third.kind, 'success')
  assert.equal(calls[2].options.outDir, path.resolve('C:\\会话目录', '生成音源'))
})

await check('相对输出目录按会话目录解析，绝对路径保持不变', () => {
  assert.equal(resolveOutDir('', 'C:\\会话目录'), 'C:\\会话目录')
  assert.equal(resolveOutDir('  生成音源  ', 'C:\\会话目录'), path.resolve('C:\\会话目录', '生成音源'))
  assert.equal(resolveOutDir('D:\\别的目录', 'C:\\会话目录'), 'D:\\别的目录')
})

await check('仅 GitHub 固定域名指向回环地址时允许走本机加速器', () => {
  assert.equal(isGithubLocalAccelerator('api.github.com', ['127.0.0.1']), true)
  assert.equal(isGithubLocalAccelerator('raw.githubusercontent.com', ['127.0.0.1']), true)
  assert.equal(isGithubLocalAccelerator('api.github.com', ['140.82.112.5']), false)
  assert.equal(isGithubLocalAccelerator('evil.example.com', ['127.0.0.1']), false)
  assert.equal(isGithubLocalAccelerator('api.github.com', ['127.0.0.1', '10.0.0.5']), false)
  assert.equal(isGithubLocalAccelerator('api.github.com', []), false)
})

await check('/lx-source 失败、取消、带附件时返回错误文本', async () => {
  const failing = createBuildCommand(noopLogger, async () => ({ ok: false, message: '没有后端通过测活', reportFile: 'R' }))
  const failed = await failing(invocationOf(''))
  assert.equal(failed.kind, 'error')
  assert.equal(failed.text, '没有后端通过测活\n报告：R')

  const throwing = createBuildCommand(noopLogger, async () => { throw new Error('断网了') })
  const thrown = await throwing(invocationOf(''))
  assert.equal(thrown.kind, 'error')
  assert.match(thrown.text, /断网了/)

  const controller = new AbortController()
  controller.abort()
  let called = false
  const cancelledHandler = createBuildCommand(noopLogger, async () => { called = true; return { ok: true } })
  const cancelled = await cancelledHandler(invocationOf('', { signal: controller.signal }))
  assert.equal(cancelled.kind, 'error')
  assert.equal(called, false)
  assert.match(cancelled.text, /已取消/)

  const attached = await createBuildCommand(noopLogger, async () => ({ ok: true }))(
    invocationOf('', { attachments: [{ type: 'text' }] }),
  )
  assert.equal(attached.kind, 'error')
  assert.match(attached.text, /用法/)
})

await check('已取消的 signal 不会启动流水线子进程', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => runBuildChild({ outDir: tmpdir() }, noopLogger, controller.signal), /已取消/)
})

await check('formatSummary 与 sessionCwd 的兜底', () => {
  assert.equal(formatSummary({ ok: false, message: '', reportFile: '' }), '生成失败')
  assert.equal(formatSummary({ ok: true, message: 'm', platforms: [], outFile: 'o', reportFile: 'r' }), 'm\n平台：-\n音源：o\n报告：r')
  assert.equal(sessionCwd({ agent: { session: { header: { cwd: '' } } } }), process.cwd())
})

/* ── 渲染 ─────────────────────────────────────────────────────────────── */

await check('backendsFromProbes 折出一条后端', () => {
  const backends = backendsFromProbes([probe])
  assert.equal(backends.length, 1)
  const b = backends[0]
  assert.equal(b.base, 'https://api.example.com')
  assert.equal(b.path, '/api/v1/song/url')
  assert.deepEqual(b.query, { id: '<id>', level: '<quality>', key: '<key>' })
  assert.deepEqual(b.qualityMap, { '320k': '320k' })
  assert.equal(b.keyParam, 'key')
  assert.equal(b.keyValue, 'abc123')
})

await check('同基址同参数同平台的后端合并成一条，留通过率高的', () => {
  const weak = { ...probe, attempts: [{ ...probe.attempts[0], ok: false, error: '片段' }, probe.attempts[0]] }
  const strong = { ...probe, attempts: [probe.attempts[0], { ...probe.attempts[0] }] }
  const backends = backendsFromProbes([probe, weak, strong])
  assert.equal(backends.length, 1)
  assert.equal(backends[0].passed, 2)
  assert.equal(backends[0].total, 2)
})

await check('foldRequest 丢弃参数全在 body 的 POST', () => {
  assert.equal(foldRequest('https://api.example.com/song', { method: 'POST' }), null)
})

await check('内置模版本身可解析', () => {
  new vm.Script(templateText)
})

await check('四张表按括号配平替换且产物可解析', () => {
  const backends = backendsFromProbes([probe])
  const out = buildSourceFile({
    templateText,
    backends,
    name: '我的音源',
    date: '2026.01.01',
    releases: { lxmusic: { tag: 'V261208', count: 3 } },
    total: 3,
  })
  new vm.Script(out) // 语法解析，不执行
  assert.match(out, /const SERVERS = \{\n {2}"api_example_com_wy_0": "https:\/\/api\.example\.com",\n\}/)
  assert.match(out, /const DEFAULT_TIERS = \{\n {2}wy: \[\["api_example_com_wy_0"\]\],\n\}/)
  assert.match(out, /@version 2026\.01\.01/)
  assert.match(out, /@description 自动合成：从 lxmusic@V261208 采集 3 个音源脚本/)
})

await check('BACKENDS 里一个后端一条紧凑 JSON', () => {
  const many = [probe, { ...probe, file: 'b.js', attempts: [{ ...probe.attempts[0], track: 'x', requests: [{ ...probe.attempts[0].requests[0], url: 'https://api.example.com/api/v2/song/url?id=x&level=320k' }] }] }]
  const out = buildSourceFile({ templateText, backends: backendsFromProbes(many), name: '我的音源', date: '2026.01.01', releases: {}, total: 2 })
  const block = out.slice(out.indexOf('const BACKENDS = ['), out.indexOf('const PLATFORMS'))
  assert.equal((block.match(/"adapter":"template"/g) || []).length, 2)
  assert.equal(block.split('\n').filter((line) => line.trim().startsWith('{')).length, 1)
})

await check('报告表格挨过转义', () => {
  const backends = backendsFromProbes([{ ...probe, file: 'a|b\nc.js' }])
  const md = buildReportMarkdown({
    probes: [probe],
    backends,
    date: '2026.01.01',
    releases: {},
    failures: [{ source: 'lxsource', message: 'HTTP 403' }],
  })
  assert.match(md, /a\\\|b c\.js/)
  assert.match(md, /采集失败：lxsource（HTTP 403）/)
})

/* ── 时长解析 ──────────────────────────────────────────────────────────── */

await check('MP3 按比特率折算时长', () => {
  const head = Buffer.alloc(4)
  head.writeUInt8(0xff, 0)
  head.writeUInt8(0xfb, 1) // MPEG1 Layer3
  head.writeUInt8(0x90, 2) // bitrate index 9 → 128kbps, 44100Hz
  head.writeUInt8(0x00, 3)
  assert.equal(mp3Seconds(head, 4_800_000), 300)
  assert.equal(mp3Seconds(Buffer.alloc(4), 4_800_000), 0)
})

await check('FLAC 读 STREAMINFO 总采样数', () => {
  const buf = Buffer.alloc(64)
  buf.write('fLaC', 0, 'latin1')
  buf.writeUInt8(0, 4) // 最后一个 metadata block + 类型 0
  const p = 8
  const sampleRate = 44100
  buf.writeUInt8((sampleRate >> 12) & 0xff, p + 10)
  buf.writeUInt8((sampleRate >> 4) & 0xff, p + 11)
  buf.writeUInt8((sampleRate & 0x0f) << 4, p + 12)
  buf.writeUInt32BE(44100 * 200, p + 14)
  assert.equal(flacSeconds(buf), 200)
})

await check('M4A 读 mvhd 的 timescale/duration', () => {
  const buf = Buffer.alloc(64)
  buf.write('mvhd', 0, 'latin1')
  buf.writeUInt8(0, 4) // version 0
  buf.writeUInt32BE(1000, 16)
  buf.writeUInt32BE(300_000, 20)
  assert.equal(m4aSeconds(buf), 300)
})

/* ── zip ──────────────────────────────────────────────────────────────── */

await check('zip 读出条目并跳过越界路径', () => {
  const zip = storedZip([['V261208/优质/a.js', 'lx'], ['../evil.js', 'x']])
  const entries = readZip(zip)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, 'V261208/优质/a.js')
  assert.equal(entries[0].data.toString('latin1'), 'lx')
})

await check('zip 拒绝截断的档案', () => {
  assert.throws(() => readZip(Buffer.alloc(10)), /不是有效的 zip/)
})

/* ── 沙箱 ──────────────────────────────────────────────────────────────── */

await check('沙箱采集能力清单与直链', async () => {
  const script = `
    const { EVENT_NAMES, on, send } = globalThis.lx
    on(EVENT_NAMES.request, () => 'https://cdn.example.com/x.mp3')
    send(EVENT_NAMES.inited, { sources: { wy: { type: 'music', qualitys: ['320k', 'flac'] } } })
    setInterval(() => {}, 5)
  `
  const result = await probeScript({ file: 'fake.js' }, { text: script, tracks: { wy: [{ songmid: '1', name: 'a', singer: 'b' }] } })
  assert.equal(result.loaded, true, result.error)
  assert.deepEqual(result.platforms, { wy: ['320k', 'flac'] })
  assert.equal(result.attempts.length, 1)
  assert.equal(result.attempts[0].ok, true)
  assert.equal(result.attempts[0].url, 'https://cdn.example.com/x.mp3')
})

await check('沙箱提供 currentScriptInfo', async () => {
  const script = `
    const info = globalThis.lx.currentScriptInfo
    if (!info || !info.name || !info.version || !info.author || !info.description || !info.homepage) {
      throw new Error('currentScriptInfo 字段不全')
    }
    globalThis.lx.on('request', () => 'https://a.example.com/b.mp3')
  `
  const meta = { name: 'X', version: 'v1', author: 'A', description: 'D', homepage: 'H' }
  const result = await probeScript({ file: 'info.js', meta }, { text: script, tracks: {} })
  assert.equal(result.loaded, true, result.error)
})

await check('沙箱断开 lx 的原型链', async () => {
  const script = `
    if (globalThis.lx.constructor !== undefined) throw new Error('lx 原型未断开')
    if (globalThis.lx.on.constructor !== undefined) throw new Error('lx.on 原型未断开')
    globalThis.lx.on('request', () => 'https://a.example.com/b.mp3')
  `
  const result = await probeScript({ file: 'hardened.js' }, { text: script, tracks: {} })
  assert.equal(result.loaded, true, result.error)
})

await check('脚本没有 request 处理器时如实报错', async () => {
  const result = await probeScript({ file: 'empty.js' }, { text: 'void 0', tracks: {} })
  assert.equal(result.loaded, true)
  assert.equal(result.error, '没有注册 request 处理器')
})

await check('todayString 补零', () => {
  assert.equal(todayString(new Date(2026, 0, 5)), '2026.01.05')
})

/* ── 常驻探针池 ────────────────────────────────────────────────────────── */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const oneTrack = { wy: [{ songmid: '1', name: 'a', singer: 'b' }] }
const poolOptions = { tracks: oneTrack, handlerTimeout: 8000, requestTimeout: 2000 }

await check('池并发跑四个脚本快过串行，结果不串门', async () => {
  const pool = createPool(2, poolOptions)
  const started = Date.now()
  const results = await Promise.all([0, 1, 2, 3].map((i) => pool.run({ file: `f${i}.js`, text: `
    const { EVENT_NAMES, on, send } = globalThis.lx
    send(EVENT_NAMES.inited, { sources: { wy: { type: 'music', qualitys: ['320k'] } } })
    on(EVENT_NAMES.request, () => new Promise((r) => setTimeout(() => r('https://cdn.example.com/${i}.mp3'), 250)))
  ` })))
  const elapsed = Date.now() - started
  pool.close()
  assert.deepEqual(results.map((r) => r.file), ['f0.js', 'f1.js', 'f2.js', 'f3.js'])
  for (const [i, r] of results.entries()) assert.equal(r.attempts[0].url, `https://cdn.example.com/${i}.mp3`)
  // 4 单 250ms、两路并发 ≈ 500ms；串行至少 1000ms
  assert.ok(elapsed < 950, `并发没用上：${elapsed}ms`)
})

await check('池超时判死、补员后下一个脚本照常跑', async () => {
  const pool = createPool(1, { ...poolOptions, probeTimeout: 900 })
  const stuck = await pool.run({ file: 'hang.js', text: `
    const { EVENT_NAMES, on, send } = globalThis.lx
    send(EVENT_NAMES.inited, { sources: { wy: { type: 'music', qualitys: ['320k'] } } })
    on(EVENT_NAMES.request, () => new Promise(() => {}))
  ` })
  assert.equal(stuck.loaded, false)
  assert.match(stuck.error, /超时/)
  const alive = await pool.run({ file: 'after.js', text: `
    const { EVENT_NAMES, on, send } = globalThis.lx
    send(EVENT_NAMES.inited, { sources: { wy: { type: 'music', qualitys: ['320k'] } } })
    on(EVENT_NAMES.request, () => 'https://cdn.example.com/after.mp3')
  ` })
  pool.close()
  assert.equal(alive.loaded, true, alive.error)
  assert.equal(alive.attempts[0].ok, true)
})

/* ── 端到端：探测缓存与失效重探（只在 127.0.0.1 上跑） ─────────────────── */

const audioHead = Buffer.alloc(2048)
audioHead.write('ID3', 0, 'latin1')
audioHead.writeUInt8(0xff, 10)
audioHead.writeUInt8(0xfb, 11)
audioHead.writeUInt8(0x90, 12)
audioHead.writeUInt8(0x00, 13)

let audioAlive = true
let apiPort = 0
const apiServer = http.createServer((req, res) => {
  if (req.url.startsWith('/api/song')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ url: `http://127.0.0.1:${apiPort}/audio.mp3` }))
    return
  }
  if (req.url === '/slow') {
    setTimeout(() => { res.writeHead(200); res.end('ok') }, 100)
    return
  }
  if (!audioAlive) { res.writeHead(404); res.end('gone'); return }
  res.writeHead(206, {
    'Content-Type': 'audio/mpeg',
    'Content-Length': String(audioHead.length),
    'Content-Range': `bytes 0-${audioHead.length - 1}/5000000`,
  })
  res.end(audioHead)
})
await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
apiPort = apiServer.address().port

await check('限流器运行中调高上限不会把名额算重', async () => {
  setRequestConcurrency(2)
  const started = Date.now()
  const tasks = Array.from({ length: 16 }, () => httpRequest(`http://127.0.0.1:${apiPort}/slow`, { timeout: 5000, allowPrivateNetwork: true }))
  await sleep(20)
  setRequestConcurrency(8)
  const all = await Promise.all(tasks)
  const elapsed = Date.now() - started
  assert.equal(all.length, 16)
  for (const r of all) assert.equal(r.status, 200)
  // 16 个 100ms 请求、上限 8：两批 ≈ 200ms。名额被算重时，调高上去的空位会全部泄漏，
  // 并发退回 2，耗时会翻到 800ms 上下。
  assert.ok(elapsed < 500, `限流器没放开：${elapsed}ms`)
})

await check('默认拒绝访问本机或内网地址', async () => {
  await assert.rejects(
    () => httpRequest(`http://127.0.0.1:${apiPort}/slow`, { timeout: 2000 }),
    /禁止访问/,
  )
  await assert.rejects(
    () => httpRequest('http://169.254.169.254/latest/meta-data/', { timeout: 2000 }),
    /禁止访问/,
  )
})

const workDir = await mkdtemp(path.join(tmpdir(), 'lx-smoke-build-'))
const cacheDir = path.join(workDir, '.lx-cache')
await mkdir(path.join(cacheDir, 'V1', '优质'), { recursive: true })
await writeFile(path.join(cacheDir, 'V1', '优质', 'fake.js'), fakeScript(`http://127.0.0.1:${apiPort}`), 'utf8')

const buildOptions = {
  noFetch: true,
  outDir: workDir,
  cacheDir,
  tracks: { wy: [{ songmid: '259138', name: '青花瓷', singer: '刘芳' }] },
  minSeconds: 1,
  concurrency: 1,
  allowPrivateNetwork: true,
  log: () => {},
}

await check('端到端生成音源，第二次走探测缓存', async () => {
  const first = await build(buildOptions)
  assert.equal(first.ok, true, first.message)
  assert.equal(first.alive, 1)
  const outText = await readFile(first.outFile, 'utf8')
  assert.match(outText, /wy: \[\["b127_0_0_1_wy_0"\]\],/)
  new vm.Script(outText)

  const logs = []
  const second = await build({ ...buildOptions, log: (m) => logs.push(m) })
  assert.equal(second.ok, true, second.message)
  assert.ok(logs.some((m) => m.includes('探测缓存命中 1/1')), logs.join('\n'))
  assert.ok(logs.some((m) => m.includes('全部命中缓存')), logs.join('\n'))
})

await check('缓存命中但直链全灭时当轮重探', async () => {
  audioAlive = false
  const logs = []
  const result = await build({ ...buildOptions, log: (m) => logs.push(m) })
  assert.equal(result.ok, false)
  assert.ok(logs.some((m) => m.includes('重新探测')), logs.join('\n'))
})

apiServer.close()
await rm(workDir, { recursive: true, force: true })
await sleep(50)

console.log(`\n${passed} 项自检通过`)
