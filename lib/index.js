/**
 * 插件入口：注册模型工具 `lx_source_build`，并把自带的 `build-lx-source` 技能
 * 登记到宿主技能注册表，作为 `/` 菜单和自然语言触发的唯一入口。
 *
 * 流水线「采集音源 → 探针测活 → 合成合并音源」由 runner.js 的子进程边界执行 ——
 * 宿主对进程级未处理拒绝零容忍，而这条流水线要碰第三方混淆脚本，所以边界放在进程上。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { formatSummary, runBuildChild, sessionCwd } from './runner.js'
import { registerBuildSkill } from './skill.js'

export const name = 'lx-source-builder'

/** 依赖宿主工具注册表；拿不到它这个插件什么也做不了。 */
export const inject = ['tools']

const LOG_SCOPE = 'lx-source-builder'

/** 宿主给的 logger 是工厂；没有时退化成无操作，绝不因为写日志抛错。 */
function createLogger(ctx) {
  let logger
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger.call(ctx, LOG_SCOPE) : undefined
  } catch {
    logger = undefined
  }
  const emit = (level, message) => {
    try {
      const fn = logger && logger[level]
      if (typeof fn === 'function') fn.call(logger, message)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }
  return { info: (message) => emit('info', message), warn: (message) => emit('warn', message) }
}

const backendsSchema = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true },
      platform: { type: 'string', required: true },
      quality: { type: 'string', required: true },
      group: { type: 'string', required: true },
      label: { type: 'string', required: true },
      base: { type: 'string', required: true },
    },
  },
}

/**
 * 单个平台的测试曲目数组。探针只读 `songmid`，`name` / `singer` 只用于报告。
 *
 * 每次都要新造一份：参数 schema 编译时会把同一个对象实例的第二次出现判成
 * 循环引用，五个平台共用一份会直接编译失败。
 */
const tracksOfPlatform = () => ({
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      songmid: { type: 'string', required: true },
      name: { type: 'string' },
      singer: { type: 'string' },
    },
  },
})

const emptyResult = (message) => ({
  ok: false, message, date: '', template: '', outFile: '', reportFile: '',
  total: 0, alive: 0, platforms: [], backends: [],
})

export function apply(ctx) {
  const logger = createLogger(ctx)

  ctx.tools.register(defineTool({
    name: 'lx_source_build',
    description: [
      '生成合并音源：抓取 guoyue2010/lxmusic- 的最新 Release 与 liuyunss/LX-source 的脚本，',
      '在沙箱里跑出各自的后端接口，逐条验证是不是能完整播放的整曲（排除几十秒片段），',
      '再把通过的后端按「我的音源.js」模版拼成 我的音源YYYY.MM.DD.js。',
      '用户说「生成音源 / 更新音源 / 合并音源」时用这个工具。',
    ].join(''),
    parameters: {
      outDir: { type: 'string', description: '输出目录，默认当前会话工作目录。生成的音源、报告、.lx-cache 都落在这里。' },
      template: { type: 'string', description: '模版音源文件路径，默认 <outDir>/我的音源.js，再退到插件内置模版。' },
      cacheDir: { type: 'string', description: '缓存目录，默认 <outDir>/.lx-cache。多个项目想共用一份采集结果时指到这里。' },
      only: { type: 'string', description: '只跑文件名包含这段文字的脚本，调试用。' },
      limit: { type: 'integer', description: '最多跑几个脚本，调试用。' },
      minSeconds: { type: 'integer', description: '判定「整曲」的最短时长，默认 120 秒。低于它的算片段。' },
      tracks: {
        type: 'object',
        additionalProperties: true,
        properties: {
          wy: tracksOfPlatform(),
          tx: tracksOfPlatform(),
          kw: tracksOfPlatform(),
          kg: tracksOfPlatform(),
          mg: tracksOfPlatform(),
        },
        description: '覆盖测试曲目，形如 {"wy":[{"songmid":"347230","name":"海阔天空","singer":"Beyond"}]}。',
      },
      noFetch: { type: 'boolean', description: '跳过网络采集，直接复用 .lx-cache 里已有的脚本。' },
      fresh: { type: 'boolean', description: '忽略探测缓存，把每个脚本都重新探一遍。' },
      concurrency: { type: 'integer', description: '同时探几个脚本，默认按本机核数取 2–8。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          message: { type: 'string', required: true },
          date: { type: 'string', required: true },
          outFile: { type: 'string', required: true },
          reportFile: { type: 'string', required: true },
          total: { type: 'integer', required: true },
          alive: { type: 'integer', required: true },
          template: { type: 'string', required: true },
          platforms: { type: 'array', items: { type: 'string' }, required: true },
          backends: { ...backendsSchema, required: true },
        },
      },
      render: (_args, value) => {
        return [{ type: 'text', text: formatSummary(value) }]
      },
    },
    execute: async (args = {}, exec) => {
      const started = Date.now()
      try {
        const result = await runBuildChild({
          outDir: args.outDir || sessionCwd(exec),
          cacheDir: args.cacheDir || undefined,
          templatePath: args.template || undefined,
          only: args.only || undefined,
          limit: args.limit || undefined,
          minSeconds: args.minSeconds || undefined,
          tracks: args.tracks || undefined,
          noFetch: Boolean(args.noFetch),
          fresh: Boolean(args.fresh),
          concurrency: args.concurrency || undefined,
        }, logger)
        logger.info(`完成，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`)
        return result
      } catch (error) {
        const message = (error && error.message) || String(error)
        logger.warn('失败：' + message)
        return emptyResult('生成失败：' + message)
      }
    },
  }))

  // 自带的 build-lx-source 技能要显式登记进 skills 注册表，
  // 宿主不会自动扫描插件包里的 skills/ 目录；登记后 `/` 菜单和模型技能目录里才有「生成音源」。
  ctx.inject(['skills'], (ui) => {
    registerBuildSkill(ui)
  })
}
