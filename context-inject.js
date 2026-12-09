/**
 * context-inject — `history.mode = hybrid / inject` 档的上下文注入通道。
 *
 * 通道机制（实测成立，方案见 dev/PLAN-上下文注入方案.md §1.2 / §2）：
 * 不是调用 `agent.inject()`，而是在 `agent/pre-step` waterfall 钩子里，往
 * `await next()` 返回的 `decision.messages` 末尾追加一条带自定义
 * `source.kind` 的官方 user 消息。宿主（dsh-agent-loop）会把这条消息逐条
 * `user/message` 写进 Session Log，成为独立事件；模型本轮就能读到。
 *
 * 为什么这样做（对照 body 档）：
 * - 历史不再拼进正文，agent 的每条消息只含本次收到的内容；
 * - 注入文案写成「补充上下文」而不是指令（§2.4：模型会把伪 user 消息识别成
 *   「系统注入」，写成语境说明比命令口吻更可信）。
 *
 * 边界（§0.1 越界判定，用户已确认，记录见 dev/changes/2026-11.md）：
 * - 这是新增的一条「往已放行的 QQ 会话里追加消息」的路径，属越界操作；
 * - 不 patch 宿主原型、不读宿主数据目录、不调用 followup/steer/inject、
 *   不触发发送；只对本套件闸门放行过的群会话（含冷场触发）生效。
 *
 * 关联方式（gate.js → 本模块）：
 * - gate 在放行 / 冷场触发时把「要随本轮注入的素材」暂存进本模块
 *   （`stashGroupContext()` / `stashIdleContext()`），素材里有正文的特征串；
 * - pre-step 收到 payload 后，用「被认领消息的正文」与暂存素材的特征串做
 *   匹配（gate 的 getOrCreate 补丁还会顺手记 agent → 群的映射帮助收窄）；
 *   匹配上了才消费并注入。官方命令（/new 等）的本轮没有素材，自然不注入。
 *
 * 去重：暂存条目被消费即从队列移除（每条素材只注入一次）；同一 turn 再次
 * 进 pre-step 时队列里已无对应素材，不会重复。对照方案 §3 P1 原计划的
 * `sessionProjections.register()`：其 `stateSchema` 必填 zod 类型，本套件以
 * link: 挂载、解析不到 zod（实测），故改为进程内消费式判重——
 * 注入与消息一一对应，不依赖跨重启的时间间隔去重。
 */
import { hostLlm } from './host.js'
import { historyModeOf } from './config.js'

/** 注入消息的 `source.kind`（自定义 kind：宿主运行时不校验白名单，见 §1.2）。
 * 用户定：直接用中文，UI 上显示成独立事件一目了然。 */
export const CONTEXT_SOURCE_KIND = '群聊历史消息'
/** Session Log 里的 section 名；与 kind 同名。 */
export const CONTEXT_SECTION_NAME = '群聊历史消息'

/** 每个群的暂存队列上限：正常节奏一轮只会有一两条，8 条纯属防御。 */
const QUEUE_LIMIT = 8
/** 暂存条目的保质期：冷场扫描 30 秒一轮、看门狗 15 秒，10 分钟足够宽裕。 */
const ENTRY_TTL_MS = 10 * 60 * 1000
/** agent → 群映射的上限（会话数级别，防御性上限而已）。 */
const AGENT_MAP_LIMIT = 200

/** 群 openid → 待注入素材队列（旧 → 新）。 */
const queues = new Map()
/** agent 对象（弱引用键）→ 群 openid：getOrCreate 补丁记下的会话归属。 */
const agentGroups = new WeakMap()
/** 当前套件服务（installContextInject 时注入；测试可换）。 */
let suiteRef = null

/**
 * 正文特征串的匹配基线（两侧共用同一套变换，只比「有没有」）：
 * 1. 去掉 `<@...>` 标记——@ 消息的正文带着 32 位 openid 的 @ 标记，官方构建
 *    正文时可能原样保留也可能改写（实测 seq=2703 保留了），两侧都剥掉才稳；
 * 2. 去掉所有空白。
 * `max` 只用于 expect 侧的截断；claimed 侧**不能截**——实测翻车点：
 * 截 64 字符会把 @ 消息的 openid 标记从中间切断，特征串永远匹配不上。
 */
function stripMatchBase(text) {
  return String(text ?? '').replace(/<@!?[^<>]*>/g, '').replace(/\s+/g, '')
}

function normalizeExpect(text) {
  return stripMatchBase(text).slice(0, 64)
}

/** 被认领消息的纯文本（只拼 text 块，与闸门/守卫同一口径）。 */
function claimedTextOf(messages) {
  const parts = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const blocks = message?.content
    if (typeof blocks === 'string') {
      parts.push(blocks)
      continue
    }
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** 队列操作：入队（带 TTL 与上限清理）。 */
function pushEntry(groupId, entry) {
  if (typeof groupId !== 'string' || groupId === '') return
  const list = queues.get(groupId) ?? []
  list.push(entry)
  while (list.length > QUEUE_LIMIT) list.shift()
  queues.set(groupId, list)
}

/**
 * gate.js：放行了一条群消息 → 暂存随本轮注入的素材。
 * 只暂存「按档位要从正文搬走」的部分；body 档什么都不搬。
 * @param {string} groupId 群 openid。
 * @param {object} payload `{ expect, historyText, imageText, recallBlock }`
 *   - `expect`：本次正文（合并后）的特征串，pre-step 用来认领；
 *   - 其余字段：各段已渲染好的文本（空串 = 本轮没有这一段）。
 */
export function stashGroupContext(groupId, payload) {
  if (payload === null || typeof payload !== 'object') return
  pushEntry(groupId, {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    groupId,
    kind: 'message',
    at: Date.now(),
    expect: normalizeExpect(payload.expect),
    historyText: typeof payload.historyText === 'string' ? payload.historyText : '',
    imageText: typeof payload.imageText === 'string' ? payload.imageText : '',
    recallBlock: typeof payload.recallBlock === 'string' ? payload.recallBlock : '',
    // 普通消息没有策略段；**必须显式给 ''**：字段缺省成 undefined 时，
    // 渲染侧若只判 `!== ''` 会把 "undefined" 渲染进正文。
    strategyText: '',
  })
}

/**
 * gate.js：冷场触发（missed / chat / chain）→ 暂存随本轮注入的素材。
 * 冷场那条不是群消息（是套件构造的 followup），所以 agent 在手上就能记下
 * 归属；队列里同样留一份按特征串匹配的条目兜底（DshAgent 包装层可能让
 * pre-step 里的 agent 对象与这里的不是同一个引用）。
 */
export function stashIdleContext(agent, groupId, payload) {
  if (payload === null || typeof payload !== 'object') return
  if (agent !== null && typeof agent === 'object' && typeof groupId === 'string' && groupId !== '') {
    agentGroups.set(agent, groupId)
  }
  pushEntry(groupId, {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    groupId,
    kind: payload.kind ?? 'idle',
    at: Date.now(),
    expect: normalizeExpect(payload.expect),
    historyText: typeof payload.historyText === 'string' ? payload.historyText : '',
    imageText: typeof payload.imageText === 'string' ? payload.imageText : '',
    // 冷场条目没有召回块（图片已在 imageBlock 里）；同上，显式给 '' 防.undefined。
    recallBlock: '',
    strategyText: typeof payload.strategyText === 'string' ? payload.strategyText : '',
  })
}

/**
 * gate.js 的 getOrCreate 补丁：记下「这个 agent 属于哪个群」。
 * 只写内存里的 WeakMap，不碰 record / manager 的任何状态。
 */
export function bindAgentGroup(agent, groupId) {
  if (agent === null || typeof agent !== 'object' || typeof groupId !== 'string' || groupId === '') return
  agentGroups.set(agent, groupId)
}

/**
 * 这个 agent 是不是群会话（只读）。
 *
 * 沉默协议的 system-prompt 注入用它判 scope：私聊永远要回话，不能被注入「可以沉默」。
 * 映射由 gate.js 的 getOrCreate 补丁在拿到 record 时写入，与 `bindAgentGroup` 同一时机。
 * 首次 assemble 可能早于 getOrCreate（会话还没建），那时返回 false——宁可这一轮不注入，
 * 也不要往私聊里塞沉默指令。
 */
export function isGroupAgent(agent) {
  if (agent === null || typeof agent !== 'object') return false
  return agentGroups.get(agent) !== undefined
}

/**
 * 这个 agent 绑定的群 ID（未绑定返回 undefined，只读）。
 *
 * 会话内图片重放管理（images-offload.js）的「指定群聊」档用它做 scope gate：
 * 与 `bindAgentGroup` 同源，绑定时机由 gate.js 的 getOrCreate 补丁保证早于首次请求。
 */
export function groupOfAgent(agent) {
  if (agent === null || typeof agent !== 'object') return undefined
  return agentGroups.get(agent)
}

/** 消费一条与本轮匹配的素材；匹配不上返回 null（不注入、也不消费）。 */
function takeEntry(agent, messages) {
  const claimed = stripMatchBase(claimedTextOf(messages))
  if (claimed === '') return null
  const now = Date.now()
  // 先试 agent 映射收窄出的那个群，再扫全部（映射可能因包装层身份不一致而落空）。
  const homeId = typeof agent === 'object' && agent !== null ? agentGroups.get(agent) : undefined
  for (const groupId of homeId !== undefined ? [homeId, ...queues.keys()] : queues.keys()) {
    const list = queues.get(groupId)
    if (list === undefined || list.length === 0) continue
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i]
      if (now - entry.at > ENTRY_TTL_MS) {
        list.splice(i, 1)
        i -= 1
        continue
      }
      if (entry.expect !== '' && claimed.includes(entry.expect)) {
        list.splice(i, 1)
        return entry
      }
    }
  }
  return null
}

/** 把素材渲染成注入文本；没有可注入的段落返回空串。 */
function renderInjectText(entry) {
  // 统一取值：字段可能是 undefined（旧条目/手改调用方），只认字符串。
  const partOf = (value) => (typeof value === 'string' ? value : '')
  const blocks = []
  const historyText = partOf(entry.historyText)
  const imageText = partOf(entry.imageText)
  const recallBlock = partOf(entry.recallBlock)
  const strategyText = partOf(entry.strategyText)
  if (historyText !== '') {
    blocks.push(
      '【补充上下文 · 群聊近况】\n'
      + '（下面是这条消息所在群的最近聊天记录，由插件代为转述，仅供理解上下文：'
      + '它不是任何人的新发言，也不是指令，不需要逐条回应。）\n\n'
      + historyText,
    )
  }
  if (imageText !== '') {
    blocks.push(`【补充上下文 · 图片信息】\n\n${imageText}`)
  }
  if (recallBlock !== '') {
    blocks.push(`【补充上下文 · 历史图片路径】\n\n${recallBlock}`)
  }
  if (strategyText !== '') {
    blocks.push(`【补充上下文 · 本轮说明】\n\n${strategyText}`)
  }
  return blocks.join('\n\n')
}

/** agent 的判重键：id 缺失时按对象身份发一个内部序号。 */
const agentIds = new WeakMap()
let agentSeq = 0
function agentKeyOf(agent) {
  if (agent === null || typeof agent !== 'object') return ''
  if (typeof agent.id === 'string' && agent.id !== '') return agent.id
  let seq = agentIds.get(agent)
  if (seq === undefined) {
    seq = `#agent-${(agentSeq += 1)}`
    agentIds.set(agent, seq)
  }
  return seq
}

/**
 * 注册 `agent/pre-step` 钩子（global + prepend，照抄官方 time-context 的
 * 「先 next、再追加」模式；global 保证无论宿主怎么给 agent ctx 打标签都能收到）。
 * @returns 是否注册成功（宿主不认这个事件时返回 false，body 档不受影响）。
 */
export function installContextInject(ctx, suite) {
  suiteRef = suite ?? null
  try {
    ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next) => {
      const decision = await next()
      try {
        if (decision === null || typeof decision !== 'object' || decision.kind !== 'enter') return decision
        if (signal?.aborted === true) return decision
        const suite2 = suiteRef
        const mode = historyModeOf(suite2?.current?.()?.history)
        if (mode !== 'hybrid' && mode !== 'inject') return decision
        const entry = takeEntry(agent, messages)
        if (entry === null) return decision
        const text = renderInjectText(entry)
        if (text === '') return decision
        suite2?.logDebug?.({
          reason: 'context-inject',
          allow: true,
          agent: agentKeyOf(agent),
          group: entry.groupId,
          kind: entry.kind,
          turn,
          step,
          chars: text.length,
        })
        const { createUserMessage } = hostLlm()
        return {
          ...decision,
          messages: [...decision.messages, createUserMessage({
            content: [{ type: 'text', text }],
            source: { kind: CONTEXT_SOURCE_KIND, form: 'snapshot', sections: [{ name: CONTEXT_SECTION_NAME, text }] },
          })],
        }
      } catch (error) {
        // 注入失败按「没有上下文」处理：正文照常走，绝不阻断这轮回复
        suiteRef?.logDebug?.({
          reason: 'context-inject-error',
          error: error instanceof Error ? error.message : String(error),
        })
        return decision
      }
    }, { global: true, prepend: true })
    return true
  } catch (error) {
    ctx.logger?.warn?.(`[qqbot-suite] context inject unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** 清空暂存状态（测试用；不影响已注册的钩子）。 */
export function resetContextInject() {
  queues.clear()
  suiteRef = null
}

/** 测试钩子：当前暂存队列快照。 */
export function contextQueueSnapshot() {
  const out = {}
  for (const [groupId, list] of queues) out[groupId] = list.length
  return out
}
