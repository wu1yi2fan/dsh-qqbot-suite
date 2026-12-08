/**
 * qqbot-suite/idle — 冷场处理，三种模式（`idle.mode`）：
 *
 *   recall  只接上：最后一条是被语义判「不回」的（semantic-no），安静超过阈值就
 *           把它按原样重新交给 agent —— 相当于「当时没回，过一会儿补回」；
 *   chat    只找话题：同样的触发条件，但不补回，改成发一段场景说明，
 *           说什么、说不说都让它自己定；
 *   chain   接上之后，过了 chatMinutes 还是没人接，再找一次话题。
 *           链深锁死 1：找话题那一轮不会重新武装任何东西，找完即止。
 *
 * 三种模式共用同一个触发器（语义判「不回」的那条 + 安静够久），区别只在触发后做什么。
 * 只有 chain 里「接上」和「找话题」先后生效；recall 和 chat 互斥。
 *
 * 防自嗨全部落在「找话题」这条分支上，只有两条：
 *   - 判定里的 `last-is-bot`：群历史最后一条是它自己说的 → 不算冷场，不触发。
 *     这是用户定的口径——它刚说完，正是等别人接的时候；
 *   - `cooldownMinutes`：两次主动发言的最小间隔（默认 60 分钟）。这个默认值同时也
 *     盖住了 dsh-qqbot 的 `IdleEvictor`（`sessionIdleTimeout` 默认 30 分钟回收会话）：
 *     刚回收完不会立刻又去 `getOrCreate` 重建一次会话。
 * 日额度 `chatDailyLimit` 是硬上界；「接上」是响应性的（有人先说了话），不占这个额度。
 *
 * 曾经还有一套「说完没人接 30 分钟 → 当天静音该群」的护栏（`awaiting` / `muted`），
 * 已整体删除：它跟在群里发没发出去无关，只要这一轮空输出就武装，
 * 实际生效的场景恰好是「它一句话都没说」——与 `last-is-bot` 的口径冲突。
 *
 * 这个模块只做纯逻辑（判定、状态、拼正文），定时器和真正的 followup 在 gate.js：
 * 那边拿得到 agent，测试这边不启动宿主也能跑。
 */
import { clockOf, flatText, renderHistoryBlock } from './history.js'
// 可改写的提示词原文：与设置页共用同一份常量（设置页看到的原文就是这里用的句子）。
import { PROMPT_TEXT as T, SILENCE_TOKEN } from './prompts.js'

/** 冷场阈值（分钟）：用户要求锁死上限 30。 */
export const IDLE_MINUTES_MIN = 1
export const IDLE_MINUTES_MAX = 30
/** 每群每天最多主动说几次。 */
export const IDLE_DAILY_MIN = 1
export const IDLE_DAILY_MAX = 20
/** 活跃时段：24 表示到当天结束（0 点）；start > end 表示跨夜。 */
export const IDLE_HOUR_MIN = 0
export const IDLE_HOUR_MAX = 24
/**
 * 两次主动发言之间的最小间隔（分钟）：防止「说一句→又冷场→马上再说」的连环。
 * 默认 60 分钟，可配 1–240：调小等于允许它更频繁地开头，调大等于更克制。
 */
export const IDLE_COOLDOWN_MIN_MIN = 1
export const IDLE_COOLDOWN_MIN_MAX = 240
export const IDLE_COOLDOWN_DEFAULT_MIN = 60
/** 链式找话题的等待（分钟）：从「接上」触发那一刻起算，只用于 chain 模式的第二步。 */
export const IDLE_CHAT_MINUTES_MIN = 1
export const IDLE_CHAT_MINUTES_MAX = 120
/** 找话题的日额度：模式 2（chat）和模式 3（chain）的第二步共用一个计数。 */
export const IDLE_CHAT_DAILY_MIN = 1
export const IDLE_CHAT_DAILY_MAX = 20
/**
 * 冷场模式。三种共用同一个触发器（最后一条是被语义判「不回」的那条 + 安静 ≥ minutes），
 * 区别只在触发后的动作：
 *   recall → 补回；chat → 找话题；chain → 先补回，chatMinutes 后仍没人接再找话题。
 */
export const IDLE_MODES = ['recall', 'chat', 'chain']
/**
 * 冷场那一轮的「判词窗口」时长：从把这一轮交给 agent 起算，到它把话说完为止。
 *
 * 这段时间里单独一句「不接」是决策标签漏成了正文（见 `isIdleSilence`），要当空输出吞掉。
 * 有人说话就清（`noteInbound`），所以这里只是兜底上限，10 分钟够一轮跑完还有余量。
 */
export const IDLE_LABEL_MS = 10 * 60_000
/**
 * 超过这么久没动静就不算「冷场」了，算这个群今天没人。
 * 没有这条的话，重启后回填的历史群、或者一整天没人说话的群，都会在早上 9 点
 * 齐刷刷被搭话一遍——那不是防冷场，是定时广播。
 */
export const IDLE_STALE_MS = 3 * 60 * 60_000

/** 本地日期键（YYYY-MM-DD）：日上限和「当天静默」都按它算。 */
export function dayKey(at) {
  const date = new Date(Number.isFinite(at) ? at : Date.now())
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/**
 * 本地时间戳（`YYYY-MM-DD HH:mm:ss`）：冷场记录落盘时随行写一份。
 *
 * 记录里原本只有 `at`（epoch 毫秒），设置页也只显示时分秒——跨天之后
 * 「昨晚 23:50 那条」和「今早 08:10 那条」在页面上长得一样，判断不了顺序。
 * 落盘再带一份可读时间，是因为人直接看 `logs/idle-recent.jsonl` 时不会去换算毫秒。
 */
export function logStampOf(at) {
  const date = new Date(Number.isFinite(at) ? at : Date.now())
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 小时是否落在活跃时段里。start === end 视为全天。 */
export function inActiveHours(hour, start, end) {
  if (!Number.isFinite(hour) || !Number.isFinite(start) || !Number.isFinite(end)) return true
  if (start === end) return true
  if (start < end) return hour >= start && hour < end
  // 跨夜：22 → 6
  return hour >= start || hour < end
}

/** 条目的稳定标识：人类消息一般有 messageId，没有就用时间戳兜底。 */
function keyOf(entry) {
  if (entry === null || typeof entry !== 'object') return ''
  if (typeof entry.id === 'string' && entry.id !== '') return entry.id
  return Number.isFinite(entry.at) ? `t${entry.at}` : ''
}

function newGroupState() {
  return {
    /** 最近一条被语义拦下、之后还没人接的消息（只存拼正文要用的字段） */
    pending: null,
    /** 上次触发时最后一条的 key，避免同一条消息反复触发 */
    lastHandled: '',
    /** 上次主动发言时间 */
    lastFireAt: 0,
    /** 接上（补回）日计数所属日期 + 次数 */
    day: '',
    count: 0,
    /** 找话题日计数所属日期 + 次数（与接上分开记，互不挤占额度） */
    chatDay: '',
    chatCount: 0,
    /**
     * 链式武装：接上已经发过（chain 模式），等 chatMinutes 看有没有人接。
     * 有人说话即解除（noteInbound）；找话题触发时一起清掉（链深锁死 1）。
     */
    armed: false,
    armedAt: 0,
    /** 武装时的锚点消息快照：链式找话题的正文要引用它 */
    armedEntry: null,
    /** 最近一次冷场开口的时刻（判词窗口起点） */
    labelAt: 0,
  }
}

/**
 * 每群的冷场状态。只活在内存里：重启后「今天说过几次」会清零，
 * 但阈值、冷却、防自嗨都还在，最坏结果是一天多重启几次时多插两句。
 */
export class IdleTracker {
  constructor() {
    this.groups = new Map()
  }

  stateOf(groupId) {
    if (typeof groupId !== 'string' || groupId === '') return newGroupState()
    let state = this.groups.get(groupId)
    if (state === undefined) {
      state = newGroupState()
      this.groups.set(groupId, state)
    }
    return state
  }

  /** 群里有人说话：待补回的那条作废、判词窗口关掉、链式武装解除。 */
  noteInbound(groupId) {
    const state = this.stateOf(groupId)
    state.pending = null
    state.armed = false
    state.armedAt = 0
    state.armedEntry = null
    state.labelAt = 0
  }

  /**
   * 这一轮已经交给 agent 了（自动触发和设置页「立即回复」共用）。
   *
   * 只开判词窗口。早于 `followup` 调用，才能保证出站时窗口已经开着。
   */
  noteColdTurn(groupId, now) {
    const state = this.stateOf(groupId)
    state.labelAt = Number.isFinite(now) ? now : Date.now()
  }

  /** 机器人自己说了话：同样让 pending 作废（它已经参与了这段对话）。 */
  noteBot(groupId) {
    const state = this.stateOf(groupId)
    state.pending = null
  }

  /**
   * 登记一条被语义判成「不回」的消息。
   * 只有 `semantic-no` 会走到这里：关键词模式下没匹配到的消息本来就该静默，
   * 补回它们等于把关键词模式悄悄变成「全部回复」。
   */
  noteMissed(groupId, entry) {
    if (entry === null || typeof entry !== 'object') return
    const state = this.stateOf(groupId)
    state.pending = {
      id: keyOf(entry),
      at: Number.isFinite(entry.at) ? entry.at : Date.now(),
      senderId: typeof entry.senderId === 'string' ? entry.senderId : '',
      name: typeof entry.name === 'string' ? entry.name : '',
      text: typeof entry.text === 'string' ? entry.text : '',
    }
  }

  /**
   * 「接上」触发成功（模式 recall / chain 的补回那一轮）。
   *
   * 记补回自己的日额度；`arm === true`（chain 模式）时武装链：记下锚点消息快照，
   * 等待 chatMinutes 看有没有人接。chat 模式永远不武装。
   */
  noteRecallFired(groupId, entry, now, arm = false) {
    const state = this.stateOf(groupId)
    const day = dayKey(now)
    if (state.day !== day) {
      state.day = day
      state.count = 0
    }
    state.count += 1
    state.lastFireAt = now
    state.lastHandled = keyOf(entry)
    state.pending = null
    if (arm === true) {
      state.armed = true
      state.armedAt = now
      state.armedEntry = {
        id: keyOf(entry),
        at: Number.isFinite(entry?.at) ? entry.at : now,
        senderId: typeof entry?.senderId === 'string' ? entry.senderId : '',
        name: typeof entry?.name === 'string' ? entry.name : '',
        text: typeof entry?.text === 'string' ? entry.text : '',
      }
    }
  }

  /**
   * 「找话题」触发成功（模式 chat，或 chain 的第二步）。
   *
   * 记找话题自己的日额度（与接上分开）。**清掉武装且不置新的**：链深锁死 1，
   * 找话题这一轮之后当天不再有链。
   */
  noteChatFired(groupId, entry, now) {
    const state = this.stateOf(groupId)
    const day = dayKey(now)
    if (state.chatDay !== day) {
      state.chatDay = day
      state.chatCount = 0
    }
    state.chatCount += 1
    state.lastFireAt = now
    state.lastHandled = keyOf(entry)
    state.pending = null
    state.armed = false
    state.armedAt = 0
    state.armedEntry = null
  }

  /**
   * 设置页「立即回复」触发成功后的记账。
   *
   * 和 `noteRecallFired` / `noteChatFired` 只差几件事，件件都关键：
   *   - **不动额度计数**：手动点一次不该吃掉当天的主动发言额度；
   *   - **不武装链**：手动是试效果用的，不该顺手给群里布一条链。
   * 必须记的仍然要记：`lastHandled` 挡住 30 秒后扫描器把同一条再补一次，
   * `lastFireAt` 让冷却窗口照常生效。
   */
  noteManualFire(groupId, entry, now) {
    const state = this.stateOf(groupId)
    state.lastHandled = keyOf(entry)
    state.lastFireAt = Number.isFinite(now) ? now : Date.now()
    state.pending = null
  }

  /**
   * 这次没发出去（找不到会话、agent 正在跑、followup 抛错）。
   * 只把冷却时间往前推：不占当天的次数，也不标记「这条处理过了」，
   * 下次扫描还能再试一次——但别每 30 秒撞一次同样的墙。
   */
  noteFailed(groupId, now) {
    const state = this.stateOf(groupId)
    state.lastFireAt = now
  }

  reset() {
    this.groups.clear()
  }
}

/**
 * 判定这一刻该不该说话。纯函数：只读 state（不改），副作用由调用方按返回值处理。
 *
 * 触发器三种模式共用：「最后一条是被语义判『不回』的那条 + 安静 ≥ minutes」。
 * 命中后按 `config.mode` 选动作：
 *   - `recall`：补回那条（kind 'missed'）；
 *   - `chat`：发场景说明让它自己找话（kind 'chat'）；
 *   - `chain`：先补回；若已武装（补回发过）且距武装 ≥ chatMinutes，再找一次话题
 *     （kind 'chat' + reason 'chain'，正文引用武装时的锚点消息）。
 *
 * @returns {{ kind: 'missed'|'chat'|'none', entry?: object, reason: string, catchUp?: boolean }}
 *   `kind: 'none'` 时 `reason` 说明为什么——调试日志里靠它定位「为什么没触发」。
 *   `since` 是本次进程的启动时间：早于它的消息只来自落盘回填，
 *   重启后不该对着昨天的记录搭话。
 */
export function decideIdle({ ring, state, config, now, since }) {
  const at = Number.isFinite(now) ? now : Date.now()
  const list = Array.isArray(ring) ? ring : []
  const conf = config !== null && typeof config === 'object' ? config : {}
  if (conf.enabled !== true) return { kind: 'none', reason: 'disabled' }

  const hour = new Date(at).getHours()
  if (!inActiveHours(hour, conf.hoursStart, conf.hoursEnd)) return { kind: 'none', reason: 'off-hours' }

  const last = list.length > 0 ? list[list.length - 1] : null
  if (last === null || typeof last !== 'object') return { kind: 'none', reason: 'empty' }

  const st = state !== null && typeof state === 'object' ? state : newGroupState()
  const mode = IDLE_MODES.includes(conf.mode) ? conf.mode : 'recall'
  const day = dayKey(at)
  const armed = st.armed === true

  // 上一句是 agent 说的就不算冷场——它刚说完，正是等别人接的时候。
  // 唯一例外：chain 模式下补回已触发（armed）而它自己刚说完话的那一会儿——
  // 这条 bot 发言正是「接上之后有没有等来回应」的锚点。armed 期间不可能出现
  // 别的 bot 发言：任何入站都会先经 noteInbound 把 armed 清掉。
  if (last.bot === true && !armed) return { kind: 'none', reason: 'last-is-bot' }

  const key = keyOf(last)
  const lastAt = Number.isFinite(last.at) ? last.at : at

  const minutes = Number.isFinite(conf.minutes) ? conf.minutes : 10
  if (at - lastAt < minutes * 60_000) return { kind: 'none', reason: 'waiting' }
  // 启动前收到的消息只来自落盘回填。默认搭话（`catchUpOnStart`），因为那些消息
  // 是「当时真的有人说话、但没被回」——重启不该把它当成没发生过；
  // 关掉则只对本次进程收到的消息生效，重启即作废。
  const catchUp = Number.isFinite(since) && lastAt < since
  if (catchUp && conf.catchUpOnStart !== true) return { kind: 'none', reason: 'before-start' }
  // 太久没动静的不算冷场，算这个群今天没人（防重启后把死群挨个搭话）。
  if (at - lastAt > IDLE_STALE_MS) return { kind: 'none', reason: 'stale' }

  const pending = st.pending
  const pendingHit = pending !== null && typeof pending === 'object'
    && pending.id !== '' && pending.id === key
  // 重启后 `pending` 是空的（只在内存里），所以补回不能只认它：启动前那条如果
  // 至今 `answered` 还是 false，说明当时确实没回，按原样补回去才对。
  // 如果它曾经被放行并回复过，群里已经有一条 bot 发言排在它后面，
  // 上面 `last-is-bot` 就已经拦住了，走不到这里。
  const missedHit = pendingHit || (catchUp && last.answered !== true)
  const already = key !== '' && st.lastHandled === key
  const lastFireAt = Number.isFinite(st.lastFireAt) ? st.lastFireAt : 0
  const cooldownMin = Number.isFinite(conf.cooldownMinutes) ? conf.cooldownMinutes : IDLE_COOLDOWN_DEFAULT_MIN
  const cooling = lastFireAt > 0 && at - lastFireAt < cooldownMin * 60_000
  const recallUsed = st.day === day && Number.isFinite(st.count) ? st.count : 0
  const recallLimit = Number.isFinite(conf.dailyLimit) ? conf.dailyLimit : 3
  // 找话题的两道闸：日额度 + 两次发言最小间隔。
  const chatUsed = st.chatDay === day && Number.isFinite(st.chatCount) ? st.chatCount : 0
  const chatLimit = Number.isFinite(conf.chatDailyLimit) ? conf.chatDailyLimit : 2

  // ── 分支一：接上（模式 recall / chain）。只认被语义拦下的那条，响应性动作。 ──
  if (mode !== 'chat' && missedHit) {
    if (already) return { kind: 'none', reason: 'already' }
    if (recallUsed >= recallLimit) return { kind: 'none', reason: 'daily-limit' }
    if (cooling) return { kind: 'none', reason: 'cooldown' }
    return { kind: 'missed', entry: last, reason: pendingHit ? 'missed' : 'catch-up', catchUp }
  }

  // ── 分支二：找话题。日额度和冷却挡住时返回 none。 ──

  // chain 的第二步：补回发过（armed）且过了 chatMinutes 还没人接。
  // 豁免 cooldown（它不是一次新的主动决定，是同一条链的后半段）和 already
  // （补回记账时写的 lastHandled 正是这条消息，不能反过来挡住链的下半段）。
  const chainHit = mode === 'chain' && armed
    && at - (Number.isFinite(st.armedAt) ? st.armedAt : 0)
      >= (Number.isFinite(conf.chatMinutes) ? conf.chatMinutes : 15) * 60_000
  if (chainHit) {
    if (chatUsed >= chatLimit) return { kind: 'none', reason: 'chat-daily-limit' }
    return { kind: 'chat', entry: st.armedEntry ?? last, reason: 'chain', catchUp: false }
  }

  // 模式 chat：同样的触发器（被拦的那条没人接），动作换成找话题。
  if (mode === 'chat' && missedHit) {
    if (already) return { kind: 'none', reason: 'already' }
    if (chatUsed >= chatLimit) return { kind: 'none', reason: 'chat-daily-limit' }
    if (cooling) return { kind: 'none', reason: 'cooldown' }
    return { kind: 'chat', entry: last, reason: 'idle', catchUp }
  }

  return { kind: 'none', reason: pendingHit ? 'already' : 'no-pending' }
}

/** 历史块：和正常入站注入的是同一份渲染（见 history.js: renderHistoryBlock）。 */
export function historyBlockFor(ring, historyConfig, options = {}) {
  const conf = historyConfig !== null && typeof historyConfig === 'object' ? historyConfig : {}
  if (conf.window === 0) return ''
  return renderHistoryBlock(ring, {
    window: conf.window,
    maxChars: conf.maxChars,
    markAnswered: conf.markAnswered !== false,
    ...options,
  })
}

/**
 * 「你最近说过的话」块（见 dev/changes）。
 *
 * 背景：找话题（chat / chain）把历史块整段给模型时，里面最大的「话题」往往就是
 * 它自己刚说过的话——自己的旧话会被当成「还没聊完的话头」再接一遍。
 * 这里把 bot 自己的发言单独拆出来渲染成边界块，
 * 配合 `idle.chat.norepeat` 那句禁令；历史块那边用 `excludeBot` 同步滤掉，
 * 自己的话不再当素材出现两次。
 *
 * `renderHistoryBlock` 的 `excludeBot` 只滤不渲染，拆出来的条目在这里给。
 */
export function ownBlockFor(entries, options = {}) {
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : 5
  const list = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry?.bot === true)
    .slice(-limit)
  if (list.length === 0) return ''
  const lines = list.map((entry) => `${clockOf(entry?.at)} 你：${flatText(entry?.text, 80)}`)
  return ['', T['idle.chat.own.title'], ...lines, T['idle.chat.own.hint']].join('\n')
}

/**
 * 冷场提示词的「主指令」一半（拆分自原 idleStrategyBlock，用户定的口径）：
 * 「这次要你干什么」那句，**进正文**。护栏另一半（别复读 / 别客服腔 / 可沉默 / 禁占位）
 * 在 `idleGuardBlock`：body 档拼在正文末尾，hybrid / inject 档随注入通道走（见 gate.js: fireIdle）。
 * @param {'missed'|'chat'|'chain'} kind 冷场类型。
 */
export function idleCoreBlock(kind) {
  if (kind === 'missed') return T['idle.missed']
  if (kind === 'chain') return T['idle.chat.chain']
  // 角色定位由人设负责（这里不再说「你是群里的一个人…」），主指令只剩「这次要你干什么」。
  return T['idle.chat.continue']
}

/**
 * 冷场提示词的「护栏」一半：防复读 / 防客服腔 / 可沉默 / 禁占位。
 * 这些是踩坑换来的禁令（见各条目的 caution），约束的是「怎么说」，
 * 放在注入上下文里同样生效，不必和场景说明挤在同一条正文里。
 */
export function idleGuardBlock(kind) {
  if (kind === 'missed') return T['idle.missed.placeholder']
  return [
    T['idle.chat.norepeat'],
    T['idle.chat.tone'],
    T['idle.chat.silent'],
    T['idle.chat.placeholder'],
  ].join('\n')
}

/**
 * `{now}` 槽位的值：星期 + 时分（如「周三 14:43」）。
 * history.js 的 `clockOf` 只有纯 HH:MM；找话题要模型知道「现在大概什么点」
 * 才能抛应景的话题（晚上聊午饭就怪了），所以带上星期。
 */
const WEEK_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
export function nowSlotText(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${WEEK_LABELS[d.getDay()]} ${hh}:${mm}`
}

/**
 * 冷场正文的槽位值表：给 `prompts.js: fillSlots` 用。
 * `minutes` 与 body 函数同口径钳到 ≥1；调用方（gate.js: fireIdle）按类型传
 * `idle.minutes`（chat）或 `idle.chatMinutes`（chain）。
 */
export function idleSlotVars(minutes, now = new Date()) {
  return {
    minutes: String(Math.max(1, Math.round(Number.isFinite(minutes) ? minutes : 0))),
    now: nowSlotText(now),
  }
}

/**
 * 方案 A 的正文：把被拦下的那条按官方入站格式重新交给 agent。
 *
 * 正文是「叙事式」场景说明，不是给 agent 贴「这是一次补回」的机制标签：
 *   [系统事件：群内已安静 {minutes} 分钟]
 *   最后一条消息是：
 *   [昵称 (openid)] 正文
 *   （那条消息自己的图，如果有）
 *   之后群里一直没人接话。
 *   <主指令：看这段时间的话题决定说不说>
 * 三句场景文案登记在 prompts.js（idle.missed.anchor / .lead / .gap），
 * 锚点句带 {minutes} 槽位，填值在 gate.js 的 fillSlots（覆盖替换之后）。
 *
 * `[昵称 (openid)] 正文` 这个前缀不能改：guard 靠它认群聊会话，看门狗也靠它配对。
 * 它前面加了引导句后不再位于全文开头——两处判定都不要求它在开头：
 * guard 看的是 `[Current message]` 之后那段，看门狗用子串包含（见 gate.js:401）。
 * 后面不加 `(@you)`——那条消息本来就没点名，补一个反而会误导它。
 *
 * `options.imageBlock`：那条消息自己的图片路径（`Image: <路径>`）。
 * 必须给：被拦下的图当时没进官方正文，补回时正文只剩历史环里的 `[图片×1]`，
 * agent 手里没有任何路径，只能猜——实测它猜的结果是一句「不接」直接发进群。
 * 位置在消息本体之后、场景句之前：前缀和看门狗配对都不受影响。
 *
 * `options.guardBlock`（取代 omitStrategy）：护栏句（禁占位那句）。
 * body 档与 main 侧由调用方传 `idleGuardBlock('missed')` 拼进正文；
 * hybrid / inject 档传空串——护栏随注入通道走，正文只剩「场景 + 消息 + 主指令」。
 */
export function missedBody(entry, historyBlock = '', options = {}) {
  const name = typeof entry?.name === 'string' && entry.name !== '' ? entry.name : '某人'
  const senderId = typeof entry?.senderId === 'string' ? entry.senderId : ''
  const tag = senderId === '' ? `[${name}]` : `[${name} (${senderId})]`
  const body = typeof entry?.text === 'string' ? entry.text : ''
  const head = typeof historyBlock === 'string' && historyBlock !== '' ? historyBlock.trimEnd() : ''
  const imageBlock = typeof options?.imageBlock === 'string' ? options.imageBlock.trim() : ''
  const guardBlock = typeof options?.guardBlock === 'string' ? options.guardBlock.trim() : ''
  return [
    ...(head === '' ? [] : [head, '']),
    T['idle.missed.anchor'],
    T['idle.missed.lead'],
    `${tag} ${body}`,
    ...(imageBlock === '' ? [] : [imageBlock, '']),
    T['idle.missed.gap'],
    idleCoreBlock('missed'),
    ...(guardBlock === '' ? [] : ['', guardBlock]),
  ].join('\n')
}

/**
 * 模型有时不输出真正的空，而是输出一句「说明」：`[No response needed]`、`（沉默）`、
 * `（无需回复）`。官方链路只把「空输出」当成不说话（`if (!fullText.trim()) return`），
 * 这些不是空的，所以会原样发进群。
 *
 * 只在**整条消息就是这个占位**时才算（超过 40 字一律放过），避免误杀正常回答。
 */
const NON_REPLY_PATTERNS = [
  /^no\s*response\s*(?:is\s*)?needed$/i,
  /^(?:无需|不需要|不用)(?:回复|回应|回答|回话)$/,
  /^(?:没有|无)(?:需要)?(?:回复|回应)的?(?:内容|消息|必要)?$/,
  /^(?:沉默|保持沉默|不说话|不回复|跳过)$/,
  /^$/,
  /^(?:…+|\.{3,}|。{1,3}|，|,)$/,
]

/** 整条正文是不是一句「不回复」的占位说明。 */
export function isNonReply(text) {
  if (typeof text !== 'string') return false
  const s = text.trim().replace(/^[*_`\s]+/, '').replace(/[*_`\s]+$/, '')
  if (s === '') return true
  if (s.length > 40) return false
  // 去掉一层包裹的括号/方括号再判断：`（沉默）` 和 `[No response needed]` 都要认。
  const inner = s.replace(/^[（(\[【]/, '').replace(/[）)\]】]$/, '').trim()
  return NON_REPLY_PATTERNS.some((re) => re.test(inner))
}

/**
 * 「它其实想沉默，但把决定写成了正文」——最典型就是单独两个字「不接」。
 *
 * 证据（查会话存档）：模型在推理里写「我倾向不接。空输出。……
 * 但空输出需要什么都不说。直接结束。」之后，正文真的输出了「不接」两个字，
 * 还连续几轮复读同一个词发进群里。
 *
 * 为什么**不**并进 `isNonReply`：这类词在真聊天里是正常回话（「这活你接不接」→
 * 「不接」），全局拦会误杀。只在冷场补回刚开过口、还没人接的那一轮里认（见
 * `gate.js: isIdleLabel`），平时一概不碰。
 */
const IDLE_LABEL_PATTERNS = [
  /^不(?:接|看|聊|回|说|答)(?:了|这张|这个|这图|这张图)?$/,
  /^(?:接|看)(?:不了|不住|不下去)(?:了)?$/,
  /^(?:跳过|略过|pass|skip)$/i,
  /^图(?:我)?(?:看|读)不了$/,
]

/** 整条正文是不是一句「决定不回」的标签。 */
export function isIdleSilence(text) {
  if (typeof text !== 'string') return false
  const s = text.trim().replace(/^[*_`\s]+/, '').replace(/[*_`|。.!！~～\s]+$/, '')
  // 真空输出由官方链路处理（`if (!fullText.trim()) return`），这里只认「有字但等于不说话」。
  if (s === '' || s.length > 10) return false
  const inner = s.replace(/^[（(\[【]/, '').replace(/[）)\]】]$/, '').trim()
  return IDLE_LABEL_PATTERNS.some((re) => re.test(inner))
}

/**
 * 这一轮是否还在冷场判词窗口里（`isIdleLabel` 的判据，纯读，不改状态）。
 *
 * 窗口由 `noteColdTurn()` 开、`noteInbound()` 关，`IDLE_LABEL_MS` 兜底。
 * 手动触发和自动触发走同一个落点，两者都进这个窗口。
 */
export function isLabelWindow(state, now = Date.now()) {
  if (state === null || typeof state !== 'object') return false
  const at = Number.isFinite(state.labelAt) ? state.labelAt : 0
  return at > 0 && now - at <= IDLE_LABEL_MS
}

/**
 * 方案 B 的正文：不是群友发言，也不是命令，而是一段「现在轮到你决定」的说明。
 *
 * 结构调整（用户定的口径）：正文 = 场景锚点行 + 主指令（idle.chat +
 * 重写后的 continue，只抛新话题）；护栏句（norepeat / tone / silent / placeholder）
 * 经 `options.guardBlock` 进正文（body 档 / main 侧）或随注入通道走（hybrid / inject）。
 * 原来锚点行里「最后一条是某人说的：……」的引用整段删除——那条消息在历史块里
 * 本来就有，找话题也不再回应它，引用只剩噪声（纯图消息时更是只剩 `[图片×1]`）。
 *
 * `options.imageBlock`：最后那条消息自己的图片路径。**只有 hybrid / body 档传**——
 * 找话题不再回应那条消息，带图路径反而和「别提前面发言」打架；
 * inject 档本来就是空串（gate 侧收窄），missed（补回）的图照给。
 */
export function chatBody(options = {}) {
  const minutes = Number.isFinite(options.minutes) ? Math.max(1, Math.round(options.minutes)) : 0
  const historyBlock = typeof options.historyBlock === 'string' ? options.historyBlock : ''
  // 找话题轮的「你最近说过的话」边界块：由调用方（gate.js: fireIdle）拆好给进来。
  const ownBlock = typeof options.ownBlock === 'string' ? options.ownBlock : ''
  const imageBlock = typeof options.imageBlock === 'string' ? options.imageBlock.trim() : ''
  const guardBlock = typeof options.guardBlock === 'string' ? options.guardBlock.trim() : ''
  // 锚点行保持带 {minutes} 槽位的模板原文：覆盖替换（copy）发生在 gate.js，
  // 提前填好分钟数会让设置页的覆盖永远匹配不上。渲染时 fillSlots 统一填值。
  const anchor = minutes > 0 ? T['idle.chat.anchor'] : '[系统事件：群里安静下来了]'
  return [
    ...(historyBlock === '' ? [] : [historyBlock, '']),
    ...(ownBlock === '' ? [] : [ownBlock, '']),
    anchor,
    '',
    ...(imageBlock === '' ? [] : [imageBlock, '']),
    idleCoreBlock('chat'),
    ...(guardBlock === '' ? [] : ['', guardBlock]),
  ].join('\n')
}

/**
 * 链式找话题（chain 模式第二步）的正文：补回已经发过、agent 也接过了那个话头，
 * 但 chatMinutes 之后还是没人接——给它一次换个角度再抛一次的机会。
 *
 * 和 `chatBody` 的差别：这不是「群冷场了」的场景说明，而是「你刚才接的话没人理」的
 * 交底。锚点消息用武装时的快照（armedEntry），不管 agent 当时补回后说了话没有。
 *
 * 锚点行改槽位模板、删掉对那个话头的引用（同 chatBody 的理由）；
 * 主指令进正文，护栏句经 `options.guardBlock`（body 档 / main 侧）或注入通道。
 */
export function chainBody(options = {}) {
  const minutes = Number.isFinite(options.minutes) ? Math.max(1, Math.round(options.minutes)) : 0
  const historyBlock = typeof options.historyBlock === 'string' ? options.historyBlock : ''
  // 链式第二步也拆：它刚接过话头，更需要看到「哪些已经说过」。
  const ownBlock = typeof options.ownBlock === 'string' ? options.ownBlock : ''
  const guardBlock = typeof options.guardBlock === 'string' ? options.guardBlock.trim() : ''
  const anchor = minutes > 0 ? T['idle.chain.anchor'] : '[系统事件：接完那个话头已经有一会儿，一直没人接]'
  return [
    ...(historyBlock === '' ? [] : [historyBlock, '']),
    ...(ownBlock === '' ? [] : [ownBlock, '']),
    anchor,
    '',
    idleCoreBlock('chain'),
    ...(guardBlock === '' ? [] : ['', guardBlock]),
  ].join('\n')
}

/**
 * 冷场那一轮追加的「先看图」例外段。
 *
 * 背景：群提示词第五节写着「别人发图不等于要你解说这张图。没人问你图里是什么、
 * 没人让你看，就别描述……」，模型把「没人让你看」读成「可以不看」。冷场补回恰恰
 * 常常是一张图、一个字都没有，它于是跳过读图，直接输出「不接」（19:02 那次：
 * 路径已经给了，`image-handoff from idle-recall` 有记录，它没读）。
 *
 * 为什么不直接改群提示词：那是用户自己写的、每轮由官方在同一处注入的静态段落
 * （`system-prompt/assemble`，order 90）。按句子去替换人家的原文，一旦对方改了措辞
 * 就静默失效；而且会把「正常聊天」也一起改掉——而这里要的只是**冷场那一轮**。
 *
 * 所以挂 order 91 紧跟其后，只在这一轮追加一段：位置更靠后、范围更具体。
 * 只松开「看不看」，不松「解不解说」——看完照样不逐项描述图里有什么。
 */
export const COLD_START_SECTION_NAME = 'qqbot:cold-start'
// 整段作为一条可改写项（原文见 prompts.js）。拆成多个字面量再 join 会让设置页
// 只能看到碎片、覆盖时还得逐句匹配，索性一段一条。
export const COLD_START_PROMPT = T['idle.coldstart']

/** 标记多久算这一轮（一轮跑不完也有超时兜底，agent 回到 idle 时会清）。 */
const COLD_START_TTL_MS = 10 * 60 * 1000
/** agent 对象 → 标记时间。用 WeakMap：会话被回收时自动消失，不需要清理。 */
const coldStartAgents = new WeakMap()

/** 记下「接下来这一轮是冷场触发的」（`fireIdle` 里 followup 之前调）。 */
export function markColdStart(agent, now = Date.now()) {
  if (agent === null || typeof agent !== 'object') return
  coldStartAgents.set(agent, now)
}

/** agent 这一轮跑完了（`agent/status === 'idle'`）就清掉标记，避免影响后面的正常回复。 */
export function clearColdStart(agent) {
  if (agent === null || typeof agent !== 'object') return
  coldStartAgents.delete(agent)
}

/** 当前这次 `system-prompt/assemble` 是不是冷场那一轮。 */
export function isColdStart(agent, now = Date.now()) {
  if (agent === null || typeof agent !== 'object') return false
  const at = coldStartAgents.get(agent)
  if (at === undefined) return false
  if (now - at > COLD_START_TTL_MS) {
    coldStartAgents.delete(agent)
    return false
  }
  return true
}

/**
 * 把例外段拼到这一轮的 system prompt 组装结果上。
 *
 * 纯函数形式是为了能被测试直接调（真实链路里由 index.js 的
 * `system-prompt/assemble` 监听器调用）。没打标记时**原样返回同一个对象**，
 * 普通回复的提示词一个字节都不动。
 *
 * @param {object} assembled `PromptPresentation`（有 sections 数组）
 * @param {object} agent `context.agent`
 * @param {number} [now] 便于测试时间
 * @param {Function} [copy] 提示词覆盖函数（`qqbotSuite.copy`）。不传就发内置原文——
 *   这一段同样在设置页「提示词改写」里，不接上的话就是「能看见、能填、但不生效」。
 */
export function coldStartAssembly(assembled, agent, now = Date.now(), copy = null) {
  if (!isColdStart(agent, now)) return assembled
  const text = typeof copy === 'function' ? copy(COLD_START_PROMPT) : COLD_START_PROMPT
  return {
    ...assembled,
    sections: [
      ...(Array.isArray(assembled?.sections) ? assembled.sections : []),
      { name: COLD_START_SECTION_NAME, order: 91, text },
    ],
  }
}

/**
 * 沉默协议的 system-prompt 注入。
 *
 * 每轮群聊都追加一条，告诉 agent「决定不说话就输出 SILENCE_TOKEN」——口令被
 * `gate.js` 的出站补丁吞掉，群里看不到，效果等于空输出。之所以不写进人设/群提示词：
 * 那是静态配置、改一处要动用户自己的文件，而且私聊也会被带上；这里按会话 scope
 * 注入，只群聊有，私聊永远回话不受影响。
 *
 * 纯函数、`isGroup` 由调用方（index.js 从 context-inject 的 agent→群映射）传入，
 * 避免 idle.js 反向依赖 context-inject 形成循环。非群会话原样返回同一个对象。
 *
 * order 92：紧跟官方 groupPrompt（order 90）与冷场例外段（order 91）之后，
 * 位置更靠后、口径更具体，压过群提示词第五节「输出空内容」的旧说法。
 */
export const SILENCE_SECTION_NAME = 'qqbot:silence'
export const SILENCE_PROMPT = T['silence.instruction']

export function silenceAssembly(assembled, isGroup, copy = null) {
  if (isGroup !== true) return assembled
  const text = typeof copy === 'function' ? copy(SILENCE_PROMPT) : SILENCE_PROMPT
  return {
    ...assembled,
    sections: [
      ...(Array.isArray(assembled?.sections) ? assembled.sections : []),
      { name: SILENCE_SECTION_NAME, order: 92, text },
    ],
  }
}

/**
 * 整条正文是不是沉默口令。精确整条匹配（trim 后完全相等，容许一层 markdown 包裹），
 * 命中就当「什么都没说」吞掉。不放宽成子串：正常回话里提到这个词也要照常发出去。
 */
export function isSilenceToken(text) {
  if (typeof text !== 'string') return false
  const s = text.trim().replace(/^[*_`\s]+/, '').replace(/[*_`\s]+$/, '')
  return s === SILENCE_TOKEN
}
