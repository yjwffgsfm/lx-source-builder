/**
 * 离线基准：不碰外网，只用 127.0.0.1 上的假后端。
 *
 * 量的是两件事：
 *   1. 探针串行 vs 并发（池 + 脚本内 slot）到底快多少；
 *   2. 同一批脚本第二次跑（探测缓存命中）省掉多少。
 *
 * 用法：`npm run bench`
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { build } from '../lib/build.js'
import { probeAll } from '../lib/probe.js'

const SCRIPTS = 16
const API_DELAY_MS = 400
const oneTrack = { wy: [{ songmid: '259138', name: '青花瓷', singer: '刘芳' }] }

const fakeScript = (api) => `
const { EVENT_NAMES, on, send, request } = globalThis.lx
send(EVENT_NAMES.inited, { sources: { wy: { type: 'music', qualitys: ['320k'] } } })
on(EVENT_NAMES.request, (p) => new Promise((resolve, reject) => {
  request('${api}/api/song?id=' + p.info.musicInfo.songmid + '&level=320k', {}, (err, resp) => {
    if (err) return reject(err)
    try { resolve(JSON.parse(resp.body).url) } catch (e) { reject(e) }
  })
}))
`

const audioHead = Buffer.alloc(2048)
audioHead.write('ID3', 0, 'latin1')
audioHead.writeUInt8(0xff, 10)
audioHead.writeUInt8(0xfb, 11)
audioHead.writeUInt8(0x90, 12)
audioHead.writeUInt8(0x00, 13)

let port = 0
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/song')) {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ url: `http://127.0.0.1:${port}/audio.mp3` }))
    }, API_DELAY_MS)
    return
  }
  res.writeHead(206, {
    'Content-Type': 'audio/mpeg',
    'Content-Length': String(audioHead.length),
    'Content-Range': `bytes 0-${audioHead.length - 1}/5000000`,
  })
  res.end(audioHead)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
port = server.address().port
const api = `http://127.0.0.1:${port}`

const scripts = Array.from({ length: SCRIPTS }, (_, i) => ({ file: `bench-${i}.js`, group: '优质', text: fakeScript(api) }))
const probeOptions = { tracks: oneTrack, handlerTimeout: 8000, requestTimeout: 4000, allowPrivateNetwork: true, log: () => {} }

const timed = async (fn) => {
  const started = Date.now()
  const value = await fn()
  return { ms: Date.now() - started, value }
}

console.log(`\n探测 ${SCRIPTS} 个脚本（每个 1 个平台 × 1 首曲目，后端固定延迟 ${API_DELAY_MS}ms）`)
const serial = await timed(() => probeAll(scripts, { ...probeOptions, concurrency: 1, slotConcurrency: 1 }))
const pooled = await timed(() => probeAll(scripts, { ...probeOptions, concurrency: 8, slotConcurrency: 2 }))
const speedup = serial.ms / Math.max(1, pooled.ms)
console.log(`  串行（池 1 / slot 1）   ${(serial.ms / 1000).toFixed(2)}s`)
console.log(`  并发（池 8 / slot 2）   ${(pooled.ms / 1000).toFixed(2)}s`)
console.log(`  探测加速                ${speedup.toFixed(1)}x`)
for (const set of [serial.value, pooled.value]) {
  assert.equal(set.length, SCRIPTS)
  for (const r of set) assert.equal(r.attempts[0].ok, true, r.error)
}
assert.ok(speedup >= 4, `并发没跑起来：只有 ${speedup.toFixed(1)}x`)

/** 真实脚本的形态：两个平台各两首，四个 slot。 */
const twoPlatforms = {
  wy: [{ songmid: '259138', name: '青花瓷', singer: '刘芳' }, { songmid: '1929370348', name: '热带雨林', singer: '汤圆圆' }],
  tx: [{ songmid: '002qU5aY3Qu24y', name: '青花瓷', singer: '周杰伦' }, { songmid: '003uqixR0MtCUw', name: '热带雨林', singer: 'S.H.E' }],
}
const multi = Array.from({ length: 6 }, (_, i) => ({ file: `multi-${i}.js`, group: '优质', text: `
const { EVENT_NAMES, on, send, request } = globalThis.lx
send(EVENT_NAMES.inited, { sources: {
  wy: { type: 'music', qualitys: ['320k'] },
  tx: { type: 'music', qualitys: ['320k'] },
} })
on(EVENT_NAMES.request, (p) => new Promise((resolve, reject) => {
  request('${api}/api/song?id=' + p.info.musicInfo.songmid + '&level=320k', {}, (err, resp) => {
    if (err) return reject(err)
    try { resolve(JSON.parse(resp.body).url) } catch (e) { reject(e) }
  })
}))
` }))

console.log(`\n探测 6 个脚本（每个 2 个平台 × 2 首曲目 = 4 个 slot，也就是真实脚本的形态）`)
const slow = await timed(() => probeAll(multi, { tracks: twoPlatforms, concurrency: 1, slotConcurrency: 1, handlerTimeout: 8000, requestTimeout: 4000, allowPrivateNetwork: true, log: () => {} }))
const fast = await timed(() => probeAll(multi, { tracks: twoPlatforms, concurrency: 8, slotConcurrency: 2, handlerTimeout: 8000, requestTimeout: 4000, allowPrivateNetwork: true, log: () => {} }))
const multiSpeedup = slow.ms / Math.max(1, fast.ms)
console.log(`  串行（池 1 / slot 1）   ${(slow.ms / 1000).toFixed(2)}s`)
console.log(`  并发（池 8 / slot 2）   ${(fast.ms / 1000).toFixed(2)}s`)
console.log(`  探测加速                ${multiSpeedup.toFixed(1)}x`)
for (const set of [slow.value, fast.value]) {
  assert.equal(set.length, 6)
  for (const r of set) {
    assert.equal(r.attempts.length, 4, r.error)
    for (const a of r.attempts) assert.equal(a.ok, true, a.error)
  }
}
assert.ok(multiSpeedup >= 6, `多 slot 并发没跑起来：只有 ${multiSpeedup.toFixed(1)}x`)

const workDir = await mkdtemp(path.join(tmpdir(), 'lx-bench-'))
const cacheDir = path.join(workDir, '.lx-cache')
await mkdir(path.join(cacheDir, 'V1', '优质'), { recursive: true })
for (const [i] of scripts.entries()) {
  await writeFile(path.join(cacheDir, 'V1', '优质', `bench-${i}.js`), fakeScript(api), 'utf8')
}

const options = { noFetch: true, outDir: workDir, cacheDir, tracks: oneTrack, minSeconds: 1, allowPrivateNetwork: true, log: () => {} }
console.log(`\n整条流水线（采集走 .lx-cache，${SCRIPTS} 个脚本 + 测活）`)
const cold = await timed(() => build({ ...options, concurrency: 8 }))
const warm = await timed(() => build(options))
const warmSpeedup = cold.ms / Math.max(1, warm.ms)
console.log(`  冷跑（无探测缓存）      ${(cold.ms / 1000).toFixed(2)}s`)
console.log(`  热跑（缓存全命中）      ${(warm.ms / 1000).toFixed(2)}s`)
console.log(`  重复运行加速            ${warmSpeedup.toFixed(1)}x`)
assert.equal(cold.value.ok, true, cold.value.message)
assert.equal(warm.value.ok, true, warm.value.message)
assert.ok(warmSpeedup >= 5, `缓存没生效：只有 ${warmSpeedup.toFixed(1)}x`)

server.close()
await rm(workDir, { recursive: true, force: true })
console.log('')
