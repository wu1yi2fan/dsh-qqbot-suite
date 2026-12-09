/**
 * qqbot-suite/images-offload — 会话内图片重放管理（设置页「强力管理」）。
 *
 * 解决的问题：agent 用 read_image 读过的图会以图片块留在会话历史里（dsh 附件库
 * `~/.dsh/attachments/v1/objects/`），声明了图片输入的模型每轮请求都会把这些像素
 * base64 重放出去。某些供应商的图片内容审核（智谱 1301 / zai sensitive 等）会拦
 * 历史图，导致该路由在这个会话上每轮必挂（2026-12-07 排查实锤，见 dev/changes/）。
 *
 * 做法：挂 `agent/pre-step`（与 context-inject.js 同款钩子），每步请求前数一遍
 * 重放窗口里未被 offload 的图片块，超出 `image.replay.keep` 的最老部分追加官方
 * `image/offload` 会话事件——占位符渲染由已挂载的官方插件
 * `@deepseek-ai/dsh-compaction-image-offload` 的投影层负责（轮 319 后的所有请求里
 * 被省略的图都会变成本地路径占位文本），本模块只做「决策追加」，不做渲染、不碰文件。
 *
 * 边界（2026-12-08 用户确认的唯一越界点）：
 *   - 新增一条「改写 agent 会话历史」的触发路径（session.append 官方事件类型）；
 *   - 不 patch 官方原型、不读写官方落盘文件、不改加载时机；
 *   - offload 永久且跨模型生效（deepseek 侧也看到占位符）；本模块只追加、无任何
 *     「撤销」路径；关闭功能或调大 keep 不会恢复已成占位符的图。
 *
 * scope（三档，image.replay.mode）：
 *   - off（默认）：完全不工作；
 *   - all：所有群聊会话（context-inject.js 的群绑定，isGroupAgent）；
 *   - groups：仅 image.replay.groups 里列出的群（groupOfAgent 绑定值命中）。
 *   GUI / 个人会话、私聊会话永远不在范围内——pre-step 是全局钩子，gate 必须先行。
 */
import { isGroupAgent, groupOfAgent } from './context-inject.js'

/** 官方 offload 只认这两种事件里的图片块（照抄 dsh-compaction-image-offload 的遍历范围）。 */
const OFFLOAD_SOURCE_EVENTS = new Set(['user/message', 'tool/result'])

/**
 * 纯函数：从按 seq 升序的图片出现清单里算出要 offload 的目标。
 *
 * @param {Array<{seq: number, imageIndex: number}>} occurrences
 *   未 offload 的图片出现点，seq 升序（即从最老到最新）。
 * @param {number} keep 重放窗口大小（保留最新的 keep 张）。
 * @returns {Array<{seq: number, imageIndexes: number[]}>} 官方 image/offload 事件的
 *   targets 形状；无需 offload 时返回空数组。
 */
export function planOffloadTargets(occurrences, keep) {
  if (!Array.isArray(occurrences) || !Number.isFinite(keep) || keep < 0) return []
  const excess = occurrences.length - keep
  if (excess <= 0) return []
  // 最老的 excess 个出现点；occurrences 已按 seq 升序，同一条消息里的 imageIndex
  // 也按深度优先顺序递增——直接按出现顺序分组即可满足官方「组内严格递增」的约束。
  const bySeq = new Map()
  for (const { seq, imageIndex } of occurrences.slice(0, excess)) {
    if (!bySeq.has(seq)) bySeq.set(seq, [])
    bySeq.get(seq).push(imageIndex)
  }
  return [...bySeq.entries()].map(([seq, imageIndexes]) => ({ seq, imageIndexes }))
}

/**
 * 从一个会话事件里收集未 offload 的图片出现点（深度优先、块级顺序照抄官方实现）。
 * 返回 [] 表示这条事件里没有可 offload 的图。
 */
function collectOccurrences(seq, message) {
  const found = []
  let imageIndex = 0
  for (const block of message?.content ?? []) {
    if (block?.type !== 'image') continue
    if (block.offloaded !== true) found.push({ seq, imageIndex })
    imageIndex += 1
  }
  return found
}

/**
 * 对单个 agent 执行一次重放窗口检查（必要时追加 offload 决策）。
 * 所有异常吞掉记日志——图片管理绝不打断正常回复流程。
 */
function enforce(agent, suite) {
  const config = suite.current()
  const replay = config?.image?.replay
  const mode = replay?.mode ?? 'off'
  if (mode === 'off') return
  // scope gate 第一层：只认群聊会话。GUI / 个人 / 私聊会话在这里全部拦下。
  if (!isGroupAgent(agent)) return
  // scope gate 第二层：指定群聊档还要求绑定群 ID 命中清单。
  if (mode === 'groups') {
    const groupId = groupOfAgent(agent)
    const allow = replay?.groups
    if (typeof groupId !== 'string' || !Array.isArray(allow) || !allow.includes(groupId)) return
  }

  const session = agent?.session
  if (session === null || typeof session !== 'object') return
  if (typeof session.append !== 'function' || typeof session.eventAt !== 'function') {
    suite.logDebug?.({ reason: 'image-offload-skip', allow: false, why: 'session-api-unavailable', agent: agent?.id })
    return
  }
  const nodes = session.surface?.nodes
  const iterable = Array.isArray(nodes) || (nodes !== null && typeof nodes === 'object' && typeof nodes[Symbol.iterator] === 'function')
    ? nodes
    : null
  if (iterable === null) {
    suite.logDebug?.({ reason: 'image-offload-skip', allow: false, why: 'surface-nodes-unavailable', agent: agent?.id })
    return
  }

  // 收集全部未 offload 的图片出现点，然后按 seq 升序排——seq 是持久日志的单调序号，
  // 与 nodes 的遍历顺序无关地保证「最老优先」，不赌宿主遍历方向。
  const occurrences = []
  for (const seq of iterable) {
    const event = session.eventAt(seq)
    if (event === null || event === undefined) continue
    if (!OFFLOAD_SOURCE_EVENTS.has(event.type)) continue
    let message
    try {
      message = session.deriveEventMessage(event)
    } catch {
      continue
    }
    if (message === null || message === undefined) continue
    occurrences.push(...collectOccurrences(seq, message))
  }
  occurrences.sort((a, b) => a.seq - b.seq)

  const keep = replay?.keep ?? 15
  const targets = planOffloadTargets(occurrences, keep)
  if (targets.length === 0) return

  const ok = session.append('image/offload', { targets })
  // 每次决策必留痕：动了几张、窗口多大、目标落在哪些 seq——测试期的主要验收手段。
  suite.logDebug?.({
    reason: 'image-offload',
    allow: ok !== false,
    mode,
    keep,
    counted: occurrences.length,
    offloaded: targets.reduce((sum, t) => sum + t.imageIndexes.length, 0),
    firstSeq: targets[0]?.seq,
    lastSeq: targets[targets.length - 1]?.seq,
    agent: agent?.id,
    targets,
  })
}

/**
 * 安装 pre-step 钩子。返回是否注册成功（宿主不认这个事件时 false，与
 * installContextInject 同款协议）；body 里所有异常吞掉，绝不影响正常回复。
 */
export function installImageOffload(ctx, suite) {
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      // 先行：赶在本次请求组装前把窗口收回 keep 以内。
      const { signal } = payload ?? {}
      if (signal?.aborted !== true) {
        try {
          enforce(payload?.agent, suite)
        } catch (error) {
          suite.logDebug?.({
            reason: 'image-offload-error',
            allow: false,
            message: error instanceof Error ? error.message : String(error),
            agent: payload?.agent?.id,
          })
        }
      }
      return next()
    }, { global: true })
    return true
  } catch (error) {
    ctx.logger?.warn?.(`[qqbot-suite] image replay offload unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** 测试专用导出：只在 QQBOT_SUITE_DEV=1 下注入（dev/tests/run.mjs）。 */
export const __test = process.env.QQBOT_SUITE_DEV === '1'
  ? { planOffloadTargets, collectOccurrences, OFFLOAD_SOURCE_EVENTS }
  : undefined
