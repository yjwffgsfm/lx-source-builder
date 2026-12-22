/**
 * 流水线子进程的执行壳：起子进程、转日志、读结果，再把结果整理成一段人话。
 * 工具和斜杠指令共用这一层，这里不做任何业务逻辑。
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { workerEnv } from './io.js'

/** 流水线子进程入口，跟本文件同目录。 */
export const BUILD_WORKER = fileURLToPath(new URL('./build.js', import.meta.url))
/** 整条流水线的最长寿命；正常几十秒到几分钟，宽给 30 分钟兜住半死的网络。 */
export const BUILD_TIMEOUT_MS = 30 * 60 * 1000

/**
 * 会话的工作目录。工具跑在宿主进程里，`process.cwd()` 是宿主自己的启动目录，
 * 不是用户开会话时选的那个目录；`agent.session.header.cwd` 才是会话记下的绝对路径。
 */
export function sessionCwd(source) {
  const cwd = source?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

/** 把工具和斜杠指令的结果整理成同一段文本。 */
export function formatSummary(value) {
  if (!value.ok) {
    const message = value.message || '生成失败'
    return value.reportFile ? `${message}\n报告：${value.reportFile}` : message
  }
  const platforms = (value.platforms || []).join('、') || '-'
  return `${value.message}\n平台：${platforms}\n音源：${value.outFile}\n报告：${value.reportFile}`
}

/**
 * 在子进程里跑整条流水线，把结果拿回来。
 * 子进程崩溃、超时被杀，都只是这一条调用的失败，宿主照旧活着。
 * 传了 `signal` 时，取消会直接杀掉流水线子进程并抛出「已取消」。
 */
export async function runBuildChild(options, logger, signal) {
  if (signal?.aborted) throw new Error('已取消')
  const dir = await mkdtemp(path.join(tmpdir(), 'lx-build-'))
  const jobPath = path.join(dir, 'job.json')
  const resultPath = path.join(dir, 'result.json')
  let child
  let timer
  let cancelled = false
  const killChild = () => {
    try { child?.kill('SIGKILL') } catch { /* 已经退了 */ }
  }
  const onAbort = () => {
    cancelled = true
    killChild()
  }
  if (signal) signal.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  try {
    await writeFile(jobPath, JSON.stringify({ options }), 'utf8')
    if (cancelled) throw new Error('已取消')

    child = spawn(process.execPath, [BUILD_WORKER, '--build', jobPath, resultPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: workerEnv(),
    })

    // 子进程的进度日志一行一条，原样转给宿主 logger
    if (child.stdout) createInterface({ input: child.stdout }).on('line', (line) => { if (line.trim()) logger.info(line) })

    let stderr = ''
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => { if (stderr.length < 8192) stderr += chunk })
    }

    let timedOut = false
    timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, BUILD_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()

    const outcome = await new Promise((resolve) => {
      let settled = false
      const settle = (value) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      child.on('error', (error) => settle({ error: '子进程启动失败：' + ((error && error.message) || error) }))
      child.on('exit', (code, signal) => settle({ code, signal }))
    })
    clearTimeout(timer)
    if (cancelled) throw new Error('已取消')

    try {
      return JSON.parse(await readFile(resultPath, 'utf8'))
    } catch {
      const detail = stderr.trim().split('\n').slice(-3).join(' ')
      const reason = timedOut
        ? `流水线超时（${Math.round(BUILD_TIMEOUT_MS / 60000)} 分钟）`
        : outcome.error || `流水线子进程没产出结果（退出码 ${outcome.code}，信号 ${outcome.signal || '无'}）`
      throw new Error(reason + (detail ? '：' + detail : ''))
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
    rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
