/**
 * 群名 ↔ 群 ID 记录：设置页「图片重放管理 → 生效群聊」勾选列表的数据源。
 *
 * 平台没有「列出机器人已加入的全部群」的接口（docs/reference/QQBOT-API-REFERENCE.md
 * 的群接口全部是按 ID 逐个查），群 ID 只能从消息事件里来；群名要拿 ID 现场调
 * `GET /v2/groups/{id}/info` 换。这份记录把两次刷新之间拿到的对应关系留在本地：
 * 勾选列表永远从文件读，「刷新」只做合并——新增没见过的群、就地更新改了名的群，
 * **从不删除**已有记录。机器人退群、换 AppID 后旧记录也还在，去留由用户手改文件决定。
 *
 * 存储：`<suiteHome>/profiles/<profile>/group-names.json`（见 config.js: groupNamesPathOf），
 * JSON 数组 `[{id, name, at}]`；写法与 misses.js 相同（临时文件 + rename，避免写一半留半个 JSON）。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 记录上限：群 ID 按 AppID 隔离（openid 不跨机器人通用），一个机器人加过的群
 * 正常远到不了这个数；顶到上限丢最旧的，防止文件被异常数据撑爆。
 */
export const GROUP_NAMES_LIMIT = 200

/** 群名最长保留多少字：显示用，超长截断（和 misses.js 对 sender 的处理同一个思路）。 */
const NAME_MAX = 96

/** 归一化一条记录；id 为空视为坏行丢弃。 */
function toRow(entry) {
  if (entry === null || typeof entry !== 'object') return undefined
  const id = typeof entry.id === 'string' ? entry.id.trim() : ''
  if (id === '') return undefined
  const name = typeof entry.name === 'string' ? entry.name.trim().slice(0, NAME_MAX) : ''
  return { id, name, at: typeof entry.at === 'string' ? entry.at : '' }
}

/** 读记录；文件不存在、不是数组、某条坏掉都不影响其余记录。 */
export function loadGroupNames(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.map(toRow).filter(Boolean)
  } catch {
    return []
  }
}

/**
 * 合并：`fresh` 来自群健康刷新（fetchGroupHealth 的行，name 可能为空）。
 * 只收 name 非空的行；id 已存在的就地更新群名（群会改名）并刷新 `at`，
 * 不存在的新增到尾部；**已有记录一律保留**，哪怕这次刷新没查到它。
 */
export function mergeGroupNames(list, fresh) {
  const items = Array.isArray(list) ? list.slice() : []
  const rows = Array.isArray(fresh) ? fresh : []
  const now = new Date().toISOString()
  let changed = false
  for (const raw of rows) {
    const row = toRow(raw)
    if (row === undefined || row.name === '') continue
    const at = items.findIndex((item) => item.id === row.id)
    if (at === -1) {
      items.push({ id: row.id, name: row.name, at: now })
      changed = true
      continue
    }
    const current = items[at]
    if (current.name !== row.name || current.at !== now) {
      items[at] = { ...current, name: row.name, at: now }
      changed = true
    }
  }
  return { list: items, changed }
}

/** 写记录：截断到上限，先写临时文件再改名（misses.js 同款）。 */
export function saveGroupNames(file, list) {
  const items = Array.isArray(list) ? list.slice(-GROUP_NAMES_LIMIT) : []
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(items, null, 2)}\n`, 'utf8')
  renameSync(temp, file)
  return items
}
