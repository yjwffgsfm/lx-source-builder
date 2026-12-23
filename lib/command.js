/**
 * `/lx-source [输出目录]` 斜杠指令：不经过模型，直接跑同一条生成流水线。
 *
 * 只由宿主在 `commands` 服务可用时注册；没有命令界面的环境（如 headless）
 * 不会调用 `registerBuildCommand`，模型工具照常可用。
 */
import path from 'node:path'
import { formatSummary, runBuildChild, sessionCwd } from './runner.js'

export const COMMAND_NAME = 'lx-source'
export const COMMAND_DESCRIPTION = '生成合并音源：采集公开脚本、实测后端并合成「我的音源」'
export const COMMAND_INPUT_HINT = '[输出目录]'

const USAGE = '用法：/lx-source [输出目录]（不填就用当前会话工作目录；相对路径也相对当前会话工作目录）'

/**
 * 指令参数里的输出目录。相对路径必须相对会话工作目录解析：
 * 命令处理器跑在宿主进程里，直接交给流水线会落到宿主自己的 cwd（常常是 profile 目录）。
 */
export function resolveOutDir(rawInput, cwd = process.cwd()) {
  const raw = String(rawInput == null ? '' : rawInput).trim()
  return raw ? path.resolve(cwd, raw) : cwd
}

/**
 * 造一个命令处理器。`run` 可替换，测试时不必真的起子进程。
 * @param {{ info(message: string): void, warn(message: string): void }} logger
 * @param {(options: object, logger: object, signal?: AbortSignal) => Promise<any>} [run]
 */
export function createBuildCommand(logger, run = runBuildChild) {
  return async (invocation) => {
    if (invocation.attachments && invocation.attachments.length > 0) {
      return { kind: 'error', text: `${USAGE}；不接受附件。` }
    }
    const outDir = resolveOutDir(invocation.rawInput, sessionCwd(invocation))
    if (invocation.signal?.aborted) return { kind: 'error', text: '已取消生成。' }
    logger.info(`/${COMMAND_NAME} 开始：输出到 ${outDir}`)
    try {
      const result = await run({ outDir }, logger, invocation.signal)
      return { kind: result.ok ? 'success' : 'error', text: formatSummary(result) }
    } catch (error) {
      if (invocation.signal?.aborted) return { kind: 'error', text: '已取消生成。' }
      const message = (error && error.message) || String(error)
      logger.warn(`/${COMMAND_NAME} 失败：` + message)
      return { kind: 'error', text: '生成失败：' + message }
    }
  }
}

/** 在宿主的 `commands` 服务上登记 `/lx-source`。 */
export function registerBuildCommand(ctx, logger) {
  return ctx.commands.register({
    name: COMMAND_NAME,
    description: COMMAND_DESCRIPTION,
    input: { hint: COMMAND_INPUT_HINT },
    handler: createBuildCommand(logger),
  })
}
