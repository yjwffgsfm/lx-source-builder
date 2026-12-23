/**
 * 插件自带的 `build-lx-source` 技能：登记成宿主的运行时技能，
 * 这样输入 `/` 就能直接搜到「生成音源」，并交给模型按技能步骤调用 `lx_source_build`。
 *
 * 技能正文仍只维护 `skills/build-lx-source/SKILL.md` 一份，这里只负责解析
 * frontmatter 并转成 `ctx.skills.register()` 需要的数据形状。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SKILL_NAME = 'build-lx-source'
export const SKILL_PATH = fileURLToPath(new URL('../skills/build-lx-source/SKILL.md', import.meta.url))

/** 拆出 YAML frontmatter 的简单 key: value 字段和正文；正文不再带分隔线。 */
export function parseSkillMarkdown(markdown) {
  const text = String(markdown).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)
  if (!match) return { meta: {}, body: text.trim() }
  const meta = {}
  for (const line of match[1].split('\n')) {
    const colon = line.indexOf(':')
    if (colon > 0) meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim()
  }
  return { meta, body: text.slice(match[0].length).replace(/^\n+/, '').trimEnd() }
}

/** 读出要登记的技能定义；缺名字/描述就直接报错，避免悄悄塞进一个搜不到的坏条目。 */
export function loadBundledSkill(file = SKILL_PATH) {
  const { meta, body } = parseSkillMarkdown(readFileSync(file, 'utf8'))
  const name = meta.name || SKILL_NAME
  const description = meta.description || ''
  if (!description) throw new Error(`技能 ${name} 的 SKILL.md 缺少 description`)
  if (!body) throw new Error(`技能 ${name} 的 SKILL.md 没有正文`)
  return {
    name,
    description,
    content: body,
    source: 'bundled',
    path: file,
    resourceBase: { kind: 'directory', path: path.dirname(file) },
  }
}

/** 把内置技能登记到宿主的 skills 服务；返回宿主给的注销函数。 */
export function registerBuildSkill(ctx, file = SKILL_PATH) {
  return ctx.skills.register(loadBundledSkill(file))
}
