/**
 * 逐文件语法检查：`lib/` 与 `scripts/` 下每个 js / mjs。
 *
 * 不逐个写进 package.json 是因为增删文件时那份列表总会漏一个 —— 漏掉的那个恰好是
 * 唯一有语法错的，检查就成了摆设。
 */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const files = []
for (const dir of ['lib', 'scripts']) {
  for (const name of readdirSync(path.join(root, dir))) {
    if (/\.m?js$/.test(name)) files.push(`${dir}/${name}`)
  }
}

for (const file of files.sort()) {
  execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'inherit' })
  console.log('  ok  ' + file)
}
console.log(`\n${files.length} 个文件语法通过`)
