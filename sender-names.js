/**
 * 最近发言者 昵称 ↔ 发送者 ID 记录：设置页「允许使用 / 的发送者 ID」勾选列表的数据源。
 *
 * 对应关系直接来自落盘的群聊历史（group-history.jsonl，`readHistoryTail` 每条带
 * `senderId` + `name`，bot 条目用 `bot` 标记排除）：「刷新」从文件尾部倒着找最近
 * 发过言的 N 个人，**整份替换**记录——这是它与 group-names.js（只增不删）的关键
 * 差别：说话的人会越来越多，历史名单没有保留价值，留到最长只会把列表撑爆。
 * 已勾选的人不受影响：他们存在配置 `slash.allowIds` 里，页面会把不在记录里的
 * 勾选项以「（记录里没有）」的形式补显示出来。
 *
 * 存储：`<suiteHome>/profiles/<profile>/sender-names.json`
 * （见 config.js: senderNamesPathOf），JSON 数组 `[{id, name, at}]`，新 → 旧；
 * 写法与 misses.js 相同（临时文件 + rename，避免写一半留半个 JSON）。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 记录上限：页面要的是「最近发言的 10 个人」。 */
export const SENDER_NAMES_LIMIT = 10

/** 昵称最长保留多少字：显示用，超长截断（与 group-names.js 同一上限）。 */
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
export function loadSenderNames(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.map(toRow).filter(Boolean)
  } catch {
    return []
  }
}

/**
 * 从历史条目里挑最近发言的 N 个人：**从新到旧**扫，按 senderId 去重，
 * 跳过 bot 自己（`bot === true` 或 `senderId === 'bot'`，见 history.js: botEntry）。
 * 昵称取该人**最近一条**的；那条恰好是空串时继续往旧条目找非空昵称补上。
 * 返回新 → 旧的前 N 个。
 */
export function pickRecentSenders(entries, limit = SENDER_NAMES_LIMIT) {
  const rows = Array.isArray(entries) ? entries : []
  const max = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : SENDER_NAMES_LIMIT
  const map = new Map()
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const entry = rows[i]
    if (entry?.bot === true) continue
    const id = typeof entry?.senderId === 'string' ? entry.senderId.trim() : ''
    if (id === '' || id === 'bot') continue
    const name = typeof entry?.name === 'string' ? entry.name.trim().slice(0, NAME_MAX) : ''
    const found = map.get(id)
    if (found === undefined) map.set(id, { id, name, at: Number.isFinite(entry.at) ? entry.at : 0 })
    else if (found.name === '' && name !== '') found.name = name
  }
  return [...map.values()].slice(0, max)
}

/** 写记录：截断到上限，先写临时文件再改名（misses.js 同款）。 */
export function saveSenderNames(file, list) {
  const items = Array.isArray(list) ? list.slice(0, SENDER_NAMES_LIMIT) : []
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(items, null, 2)}\n`, 'utf8')
  renameSync(temp, file)
  return items
}
