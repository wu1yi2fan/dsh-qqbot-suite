/**
 * qqbot-suite/guard — QQ 会话的工具闸门 + 文件工具目录边界。
 *
 * 两件事：
 *   1. 工具权限（群聊允许 / 普通私聊允许 / 私聊特权 / 全局禁用）：身份来自
 *      `noteQqSession()` 记录的官方会话事实，在 `tools.guard()` pre-execute 每次现读配置判定；
 *      `agent/created` 的 `tools.restrict()` 只是模型侧工具列表隐藏的 best effort。
 *   2. 目录边界（2026-12-18 恢复本意）：QQ 会话（群聊、私聊、特权用户一视同仁）调用
 *      带路径参数的工具时，目标路径必须落在「机器人工作区 + 额外受管目录」内；
 *      `read_image` / `qqbot_describe_image` 额外允许读取 DSH 附件缓存与 qqbot 媒体缓存；
 *      `qqbot_send_file` 例外：官方插件自己的白名单（media + 官方 cwd + sendFile.extraRoots）
 *      与「机器人工作区 + 额外受管目录」取并集，满足其中一个即可。
 *      工作区与 extras 都为空时 fail-closed（拒绝路径类工具），`qqbot_send_file` 仅在官方
 *      也允许时放行。
 *
 * 已知边界：
 *   - restrict 只能约束全局工具，preset 里的 scope-local 工具管不到；
 *   - 这是应用层参数校验，不是内核沙箱；shell / 代码执行类工具无法按目录约束，直接拒绝。
 */
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { managedWorkspaces, dshHomeOf, DEFAULT_GROUP_TOOLS, DEFAULT_PRIVATE_TOOLS } from './config.js'
// 可改写的提示词原文：与设置页共用同一份常量（设置页看到的原文就是这里用的句子）。
import { PROMPT_TEXT as T } from './prompts.js'

export const name = 'qqbot-suite-guard'
export const inject = ['qqbotSuite', 'tools']

// ── 群聊工具白名单 ────────────────────────────────────────────────────
//
// 群里的边界是「只说话」：可以自己上网查一句，不能照着别人给的链接去读页面。
// 这两条在工具层这么切：web_search 留着，web_fetch 禁掉——别人丢链接想让它看，
// 唯一的出口就是 web_fetch。其余动作工具（命令、文件、发图发文件）一并挡掉。
//
// 判定「这是不是群聊会话」不能靠 cwd：群聊和私聊共用同一个机器人工作区。
// 靠 im-qqbot 自己写的正文前缀——`transport/inbound.js:buildUserMessage()` 在
// isGroup 时固定加 `[昵称 (openid)]`，私聊不加；`agent/inbox/inserted` 每次投递
// 都带这段正文，所以会话一开口就能认出来，不用猜 senderId 配对。
//
// 只标记群聊 agent：私聊和 GUI 会话完全不受影响。

// 群聊放行清单的默认值住 config.js（设置页要拿它做默认展示），这里只认配置。
const FALLBACK_GROUP_TOOLS = DEFAULT_GROUP_TOOLS
/**
 * 模式 2（`image.mode = 'agent'`）配套的读图工具名。
 *
 * `read_image` 在 `@deepseek-ai/dsh-tool-fs` 里注册，`qqbot_describe_image` 是官方
 * 0.5.6 的视觉理解工具。两者的放行不再由本文件在运行时隐式追加——保存流程会把
 * 它们**显式写进** `guard.allow`（见 config.js 的 `materializeGroupAllow`），
 * 设置页清单里看得见。这里只保留名字：群聊白名单判断和 image-read 日志用。
 * 只在 agent 模式有意义：另外两种模式下图片根本不会到 agent 手上。
 */
const GROUP_IMAGE_TOOL = 'read_image'
const GROUP_DENY_REASON = T['guard.deny']
const PATH_DENY_REASON = T['guard.path']

// ── 文件工具目录边界 ──────────────────────────────────────────────────
//
// 语义：机器人工作区 + 额外受管目录 = QQ 会话 Agent 允许触及的全部目录。
// 对每个带路径参数的工具，在 pre-execute 校验目标路径；越界就报错拒绝。
// 读图工具额外允许读官方缓存（DSH 附件存储/缓存、qqbot 下载的媒体），否则群聊读图会断。
// qqbot_send_file 例外：官方插件自己还有一层白名单（send-media.js:isPathAllowed，
// media + 官方 cwd + sendFile.extraRoots），两者取并集，满足其中一个即可。

const SEND_FILE_TOOL = 'qqbot_send_file'

/** 单路径参数工具 → 参数名。 */
const SINGLE_PATH_TOOLS = new Map([
  ['read', 'file_path'],
  ['write', 'file_path'],
  ['edit', 'file_path'],
  ['read_image', 'file_path'],
  ['qqbot_send_file', 'file_path'],
  ['str_replace_editor', 'path'],
  ['glob', 'path'],
  ['grep', 'path'],
])
/** 读图类工具：额外允许读缓存目录。 */
const IMAGE_READ_TOOLS = new Set(['read_image', 'qqbot_describe_image'])
/** 无法按参数约束目录的执行类工具：在 QQ 会话里一律拒绝。 */
const UNCONFINABLE_TOOLS = new Set(['bash', 'pwsh', 'shell', 'exec', 'terminal', 'run_code', 'runCode'])
const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm
/** 官方 dsh-qqbot 的插件数据根（与它 shared/dirs.js 的 resolvePluginHome 一致）。 */
function qqbotPluginHome() {
  const raw = typeof process.env.QQBOT_DATA_DIR === 'string' ? process.env.QQBOT_DATA_DIR.trim() : ''
  if (raw !== '' && isAbsolute(raw)) return resolve(raw)
  return join(homedir(), '.dsh-qqbot')
}
/** 读图工具额外允许的官方缓存目录（只读，不作为写目标）。 */
function imageCacheRootsOf() {
  const home = dshHomeOf()
  return [
    join(home, 'attachments'),
    join(home, 'cache', 'attachments'),
    join(qqbotPluginHome(), 'media'),
  ]
}
function expandHomePath(value) {
  const text = value.trim()
  if (text === '~') return homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(homedir(), text.slice(2))
  return text
}
/** 官方 dsh-qqbot `resolveAgentCwd()` 的同口径实现。 */
function officialAgentCwd(value) {
  const configured = typeof value === 'string' ? value.trim() : ''
  if (configured === '') return resolve(qqbotPluginHome(), 'workspace')
  if (configured === '~') return homedir()
  if (configured.startsWith('~/')) return resolve(homedir(), `./${configured.slice(2)}`)
  return resolve(configured)
}
/** 官方 dsh-qqbot `resolveAllowedRoot()` 的同口径实现（sendFile.extraRoots）。 */
function officialAllowedRoot(value) {
  const configured = value.trim()
  if (configured === '~') return homedir()
  if (configured.startsWith('~/')) return resolve(homedir(), `./${configured.slice(2)}`)
  return configured
}
/**
 * 官方 `qqbot_send_file` 自己的白名单根（send-media.js:isPathAllowed）：
 * media + 官方 cwd + `sendFile.extraRoots`。
 *
 * @returns `undefined` = 不知道官方配置（只按套件受管目录判）；
 *          `null` = 官方关了路径限制（restrictPaths=false，任意路径都算官方允许）；
 *          字符串数组 = 官方允许的根。
 */
function officialSendFileRoots(facts) {
  if (facts === null || typeof facts !== 'object') return undefined
  if (facts.restrictPaths === false) return null
  const roots = [join(qqbotPluginHome(), 'media'), officialAgentCwd(facts.cwd)]
  const extra = Array.isArray(facts.extraRoots) ? facts.extraRoots : []
  for (const item of extra) {
    if (typeof item !== 'string' || item.trim() === '') continue
    roots.push(officialAllowedRoot(item))
  }
  return roots
}
/** 规范化比较键：Windows 不区分大小写。 */
function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value
}
/**
 * 把路径解析成真实路径：已存在就用 realpath；不存在的目标取最近已存在祖先的 realpath
 * 再拼回后缀，防止经由符号链接祖先逃逸。
 */
export function canonicalPath(value, base) {
  const abs = isAbsolute(value) ? resolve(value) : resolve(base, value)
  try {
    return realpathSync.native(abs)
  } catch {
    // 目标不存在（例如 write 新文件），从最近已存在祖先拼回
  }
  let cur = abs
  const suffix = []
  while (true) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    suffix.unshift(relative(parent, cur))
    cur = parent
    try {
      return resolve(realpathSync.native(cur), ...suffix)
    } catch {
      // 继续向上找
    }
  }
}
/** target 是否在 root 内（包含 root 本身）；用 relative 防前缀碰撞。 */
export function isWithinRoot(root, target) {
  const rel = relative(pathKey(root), pathKey(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}
/** roots 规范化后的列表（去重）。 */
function canonicalRoots(list) {
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const canonical = canonicalPath(expandHomePath(item), process.cwd())
    const key = pathKey(canonical)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(canonical)
  }
  return out
}
/**
 * 从一个工具调用里抽出所有受边界约束的目标路径。
 * 返回 `{ kind: 'none' } | { kind: 'paths', paths } | { kind: 'unsupported' }`。
 */
export function toolTargetPaths(toolName, args) {
  if (typeof toolName !== 'string' || toolName === '') return { kind: 'none' }
  if (UNCONFINABLE_TOOLS.has(toolName)) return { kind: 'unsupported' }
  const a = args !== null && typeof args === 'object' ? args : {}
  if (toolName === 'apply_patch') {
    const input = typeof a.input === 'string' ? a.input : ''
    const paths = []
    PATCH_HEADER.lastIndex = 0
    let match
    while ((match = PATCH_HEADER.exec(input)) !== null) {
      const target = match[1].trim()
      if (target !== '') paths.push(target)
    }
    if (paths.length === 0) return { kind: 'unsupported' }
    return { kind: 'paths', paths }
  }
  if (toolName === 'qqbot_describe_image') {
    const image = typeof a.image === 'string' ? a.image.trim() : ''
    if (image === '') return { kind: 'unsupported' }
    if (/^https?:\/\//i.test(image)) return { kind: 'none' }
    return { kind: 'paths', paths: [image] }
  }
  const field = SINGLE_PATH_TOOLS.get(toolName)
  if (field === undefined) return { kind: 'none' }
  const value = typeof a[field] === 'string' ? a[field].trim() : ''
  if (value === '') {
    // glob/grep 的 path 可省略（默认会话工作区）；其余工具缺路径交给工具自己报参数错
    return toolName === 'glob' || toolName === 'grep' ? { kind: 'none' } : { kind: 'unsupported' }
  }
  return { kind: 'paths', paths: [value] }
}
/**
 * 校验一次工具调用的目录边界。
 *
 * @returns undefined（放行）或违规信息 `{ code, path }`：
 *   - `no-root`：没有任何允许目录（fail-closed）；
 *   - `unsupported`：无法按目录约束的工具或无法解析路径的调用；
 *   - `outside`：目标路径越界。
 */
export function pathBoundaryViolation(info) {
  const toolName = info?.toolName
  const args = info?.arguments
  const managedRoots = canonicalRoots(managedWorkspaces(info?.workspace ?? '', info?.extras ?? []))
  const target = toolTargetPaths(toolName, args)
  if (target.kind === 'none') return undefined
  // qqbot_send_file：官方白名单与套件受管目录取并集，满足其中一个即可。
  // 官方 restrictPaths=false 时它本就放行任意路径，套件这里也不再拦。
  let roots = managedRoots
  if (toolName === SEND_FILE_TOOL) {
    const official = officialSendFileRoots(info?.officialSendFile)
    if (official === null) return undefined
    if (Array.isArray(official)) roots = canonicalRoots([...managedRoots, ...official])
  }
  if (roots.length === 0) return { code: 'no-root', path: '' }
  if (target.kind === 'unsupported') return { code: 'unsupported', path: '' }
  const allowed = IMAGE_READ_TOOLS.has(toolName)
    ? canonicalRoots([...roots, ...(Array.isArray(info?.imageCacheRoots) ? info.imageCacheRoots : imageCacheRootsOf())])
    : roots
  const base = typeof info?.cwd === 'string' && info.cwd.trim() !== ''
    ? info.cwd
    : (roots[0] ?? process.cwd())
  for (const raw of target.paths) {
    if (raw.includes('\0')) return { code: 'outside', path: raw }
    const resolved = canonicalPath(raw, base)
    if (!allowed.some((root) => isWithinRoot(root, resolved))) return { code: 'outside', path: raw }
  }
  return undefined
}

/**
 * 模式 2 为了 `read_image` 挂了 `@deepseek-ai/dsh-tool-fs`，这个包同时带来 `read` / `write` / `edit`。
 *
 * 它们在 preset 里是 scope-local 工具，`tools.restrict()` 管不到（和 §6.6 里 web_search 一样），
 * 所以只能在 pre-execute 层挡。不加这一层，模式 2 会顺带把「读写本机文件」送给每一个 QQ 会话
 * （包括私聊）——那不是这个需求要的东西。
 */
const QQ_FS_DENIED_TOOLS = new Set(['read', 'write', 'edit'])
const QQ_FS_DENY_REASON = T['guard.deny.fs']
/** 所有 QQ 会话（群 + 私聊）的 agent。 */
const QQ_AGENTS_KEY = Symbol.for('dsh.qqbotSuiteQqAgents')
/** agent → 官方 dsh-qqbot 在 getOrCreate 时给出的可信会话身份（scope / senderId / peerId）。 */
const SESSION_IDENTITY_KEY = Symbol.for('dsh.qqbotSuiteSessionIdentity')

function qqAgents() {
  return (globalThis[QQ_AGENTS_KEY] ??= new WeakSet())
}

function sessionIdentities() {
  return (globalThis[SESSION_IDENTITY_KEY] ??= new WeakMap())
}

/** 把一个 agent 标成 QQ 会话（cwd 命中机器人工作区）。 */
export function markQqAgent(agent) {
  if (agent === null || typeof agent !== 'object') return false
  qqAgents().add(agent)
  return true
}

/**
 * 记录一个 QQ 会话的可信身份。
 *
 * 唯一来源是官方 dsh-qqbot 的 SessionManager.getOrCreate(scope, peerId, senderId, ...)：
 * scope / senderId 都由聊天平台入站消息给出（由 gate.js 的 getOrCreate 捕获钩子转交），
 * 不能用模型生成的文本或昵称代替。群聊只关心「是群」，私聊特权判定还要求 userId 非空。
 *
 * @param agent - 官方会话记录里的 agent。
 * @param info - `{ scope, peerId, senderId }`，来自 getOrCreate 的实参与返回记录。
 */
export function noteQqSession(agent, info) {
  if (agent === null || typeof agent !== 'object') return false
  const scope = info?.scope
  const kind = scope === 'group' ? 'group' : (scope === 'c2c' || scope === 'private' ? 'private' : 'unknown')
  const userId = typeof info?.senderId === 'string' ? info.senderId.trim() : ''
  const peerId = typeof info?.peerId === 'string' ? info.peerId.trim() : ''
  sessionIdentities().set(agent, { kind, userId, peerId })
  // 能走到 getOrCreate 的就一定是官方 QQ 机器人建的会话，即使 cwd 还没匹配上受管目录。
  qqAgents().add(agent)
  return true
}

/**
 * 纯权限判定：返回拒绝代码，或 undefined（放行）。
 *
 * 顺序严格固定：
 *   1. 工具名无效 → 拒绝；
 *   2. 全局禁用名单命中 → 拒绝（优先级最高，私聊特权用户也不例外）；
 *   3. 会话类型无法识别 → 拒绝；
 *   4. 拿不到可信用户 ID → 拒绝；
 *   5. 群聊：只允许群聊允许清单内的工具；
 *   6. 私聊：特权用户允许所有未被全局禁用的工具；其余用户只允许普通私聊允许清单内的工具。
 *
 * 名单只做精确匹配（区分大小写、不转换别名、不匹配候选列表）；空数组就是谁都不放。
 *
 * @param info - `{ toolName, kind, userId, guard }`；guard 是配置里的 `config.guard`。
 */
export function permissionDenial(info) {
  const toolName = info?.toolName
  if (typeof toolName !== 'string' || toolName === '' || toolName.trim() !== toolName) return 'invalid-tool'
  const guard = info?.guard !== null && typeof info?.guard === 'object' ? info.guard : {}
  const deny = Array.isArray(guard.deny) ? guard.deny : []
  if (deny.includes(toolName)) return 'global-deny'
  const kind = info?.kind
  if (kind !== 'group' && kind !== 'private') return 'unknown-session'
  const userId = info?.userId
  if (typeof userId !== 'string' || userId.trim() === '' || userId.trim() !== userId) return 'missing-user-id'
  if (kind === 'group') {
    const allow = Array.isArray(guard.allow) ? guard.allow : DEFAULT_GROUP_TOOLS
    return allow.includes(toolName) ? undefined : 'group-deny'
  }
  const privileged = Array.isArray(guard.privilegedUsers) ? guard.privilegedUsers : []
  if (privileged.includes(userId)) return undefined
  const privateAllow = Array.isArray(guard.privateAllow) ? guard.privateAllow : DEFAULT_PRIVATE_TOOLS
  return privateAllow.includes(toolName) ? undefined : 'private-deny'
}

/**
 * 是否是本插件管辖的 QQ 会话（有官方会话身份，或被群正文/旧逻辑标过）。
 * GUI 会话不在内，目录边界与工具权限都不介入。
 */
function isQqAgent(agent) {
  if (agent === null || typeof agent !== 'object') return false
  return sessionIdentities().has(agent) || qqAgents().has(agent) || groupAgents().has(agent)
}

/**
 * 对某个 agent 的工具调用做权限判定，返回拒绝代码或 undefined。
 *
 * 非 QQ 会话（不在 qqAgents / 没有会话身份）返回 undefined，不干扰 GUI 会话。
 * QQ 会话没有可信身份记录 → 按「无法识别会话类型 / 身份缺失」拒绝。
 */
export function agentToolDenial(agent, toolName, guard) {
  if (agent === null || typeof agent !== 'object') return undefined
  const identities = sessionIdentities()
  if (!qqAgents().has(agent) && !identities.has(agent)) return undefined
  const identity = identities.get(agent)
  return permissionDenial({
    toolName,
    kind: identity?.kind,
    userId: identity?.userId,
    guard,
  })
}

/**
 * 旧版固定拦截（read/write/edit）的兼容导出。
 * 新权限模型不再单独硬编码这三个工具：它们和其他工具一样按全局禁用 / 群聊允许 /
 * 私聊特权与允许清单判定（实际执行不再调用本函数）。
 */
export function qqFsDenyReason(agent, toolName) {
  if (agent === null || typeof agent !== 'object') return undefined
  if (!qqAgents().has(agent)) return undefined
  if (typeof toolName !== 'string' || toolName === '') return undefined
  return QQ_FS_DENIED_TOOLS.has(toolName) ? QQ_FS_DENY_REASON : undefined
}
/** 群聊正文前缀 `[昵称 (openid)]`；私聊正文没有这一段。 */
const GROUP_SENDER_TAG = /^\[[^\]\n]{1,64} \([^)\n]{1,80}\)\]/
const GROUP_AGENTS_KEY = Symbol.for('dsh.qqbotSuiteGroupAgents')

/** 群聊 agent 集合（WeakSet：会话回收后自动释放）。 */
function groupAgents() {
  return (globalThis[GROUP_AGENTS_KEY] ??= new WeakSet())
}

function messageText(message) {
  const blocks = message?.content
  if (!Array.isArray(blocks)) return typeof blocks === 'string' ? blocks : ''
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 这条入站正文是不是群聊的（带发送者标签）。 */
export function isGroupBody(message) {
  const text = messageText(message)
  if (text === '') return false
  // 带群历史时正文是 `[Chat history…][Current message]` + 当前这条，只看当前这条。
  const marker = '[Current message]'
  const body = text.includes(marker) ? text.slice(text.lastIndexOf(marker) + marker.length) : text
  return GROUP_SENDER_TAG.test(body.replace(/^\s+/, ''))
}

/** 把 agent 标成群聊会话。 */
export function markGroupAgent(agent) {
  if (agent === null || typeof agent !== 'object') return false
  groupAgents().add(agent)
  return true
}

/**
 * 群聊白名单 = 设置页的 `guard.allow`，原样生效。
 *
 * 跟组件/模式联动的条目（read_image / qqbot_describe_image / qqbot_bot_profile）
 * 由保存流程显式写进清单（config.js 的 `materializeGroupAllow`），这里**不做任何
 * 隐式追加**——否则「清空清单」永远清不干净，页面展示的清单也不是真实生效的。
 * 不传 `allow` 时用 `DEFAULT_GROUP_TOOLS`（测试和旧调用方用）；显式传空数组
 * 就是「群里什么工具都不给」。
 */
export function groupAllowedTools(allow) {
  return new Set(Array.isArray(allow) ? allow : FALLBACK_GROUP_TOOLS)
}

/**
 * 群聊当前实际生效的放行清单（按 `guard.allow` 原顺序，扣掉 `guard.deny`）。
 *
 * 给「群聊可用工具列表」提示段用：和 `permissionDenial` 同一份配置、同一套缺省，
 * 不另算一份；`agent/created` 的 restrict、保存流程的物化都不影响这里读到的值。
 * 不判工具是否真的注册/可见——那是调用方拿到宿主可见工具表之后再求交的事。
 */
export function effectiveGroupTools(guard) {
  const g = guard !== null && typeof guard === 'object' ? guard : {}
  const deny = Array.isArray(g.deny) ? g.deny : []
  return [...groupAllowedTools(g.allow)]
    .filter((tool) => typeof tool === 'string' && tool !== '')
    .filter((tool) => !deny.includes(tool))
}

/**
 * 这个 agent 是不是群聊会话。
 *
 * 口径与 `apply()` 里 `tools.guard()` 判 read_image 记录时一致：优先官方会话身份
 * （`noteQqSession` 记的 scope），没身份时退回正文前缀标记（`markGroupAgent`）。
 */
export function isGroupAgent(agent) {
  if (agent === null || typeof agent !== 'object') return false
  const identity = sessionIdentities().get(agent)
  if (identity?.kind === 'group') return true
  return groupAgents().has(agent)
}

/**
 * 群聊 agent 的工具白名单判断：返回拒绝理由，或 undefined（放行）。
 * 非群聊 agent 一律放行——判定只看「这个 agent 是不是在群里说过话」。
 */
export function groupDenyReason(agent, toolName, allow) {
  if (agent === null || typeof agent !== 'object') return undefined
  if (!groupAgents().has(agent)) return undefined
  if (typeof toolName !== 'string' || toolName === '') return undefined
  if (groupAllowedTools(allow).has(toolName)) return undefined
  return GROUP_DENY_REASON
}

/**
 * 记一行「agent 真的调了 read_image」。
 *
 * 这是回答用户那句「发送图片以后我不知道 agent 到底有没有读图」的唯一证据——
 * 有了它，配合 `gate.js` 的 `image-handoff`（给了哪些图），
 * 「给了没读」和「根本没给」就能一眼分开，不用再猜。
 * 只记事实，不改变任何放行结果；`read_image` 自己还会按模型路由再拒一次。
 */
function logImageRead(suite, exec) {
  try {
    const args = exec?.arguments
    const filePath = args !== null && typeof args === 'object' && typeof args.file_path === 'string'
      ? args.file_path
      : ''
    suite.logDebug?.({
      reason: 'image-read',
      allow: true,
      agent: typeof exec?.agent?.id === 'string' ? exec.agent.id : '',
      path: filePath,
    })
  } catch {
    // 日志失败不影响调用
  }
}

/** 插件入口。 */
export function apply(ctx) {
  const suite = ctx.qqbotSuite ?? ctx.get('qqbotSuite')
  if (suite === undefined) {
    ctx.logger?.warn?.('[qqbot-suite] qqbotSuite service unavailable, guard skipped')
    return
  }

  const log = (level, message) => {
    const logger = ctx.logger
    if (logger && typeof logger[level] === 'function') logger[level](message)
  }

  const snapshot = () => {
    const config = suite.current()
    // 工作区取「实际生效」的那个：运行期观测值（gate 从官方会话模块
    // `sessionManager.config.cwd` 拿到的）优先，没观测到就用 loader 里官方插件
    // 的生效配置（`im-qqbot.cwd`）。两条都是内存值——**不读宿主 patch 文件**：
    // 那份配置归宿主和官方插件，插件不该为了「早点知道路径」去翻别人的文件。
    //
    // 为什么必须退到配置值：观测值要等机器人建立第一个会话才有，而冷启动后群里
    // 可能一整天没人让它回话。只认观测值的后果是 deny 整天挂不上、设置页一直空
    // （2026-11-14 实测：每个进程都是 sessionCaptured:false）。
    const workspace = typeof suite.effectiveWorkspace === 'function'
      ? suite.effectiveWorkspace()
      : (typeof suite.botWorkspace === 'function' ? suite.botWorkspace() : '')
    const extras = Array.isArray(config.guard?.extras) ? config.guard.extras : []
    const deny = Array.isArray(config.guard?.deny) ? config.guard.deny : []
    const imageMode = typeof config.image?.mode === 'string' ? config.image.mode : 'placeholder'
    // 没配过（undefined）才退回默认清单；配了空数组就是真的一个都不放。
    const allow = Array.isArray(config.guard?.allow) ? config.guard.allow : FALLBACK_GROUP_TOOLS
    const privilegedUsers = Array.isArray(config.guard?.privilegedUsers) ? config.guard.privilegedUsers : []
    const privateAllow = Array.isArray(config.guard?.privateAllow)
      ? config.guard.privateAllow
      : DEFAULT_PRIVATE_TOOLS
    return {
      workspace,
      botWorkspace: workspace,
      extras,
      deny,
      allow,
      privilegedUsers,
      privateAllow,
      managed: managedWorkspaces(workspace, extras),
      imageMode,
      groupTools: [...groupAllowedTools(allow)],
      privateTools: [...groupAllowedTools(privateAllow)],
    }
  }

  // 只打一行诊断：以前这里还会往受管目录写 `.qqbot-guard.json` 标记，
  // 那个文件没有任何代码读取（纯排查用），已取消——受管目录不该被本插件写。
  const boot = snapshot()
  if (boot.managed.length === 0) {
    // 两个来源都空（loader 里也没读到官方插件的 cwd）才是「不知道工作区在哪」。
    const pending = boot.deny.length > 0 && boot.workspace === ''
    log('info', pending
      ? '[qqbot-suite] guard pending: 还没拿到工作区（loader 里也没读到 im-qqbot.cwd），deny 要等第一次会话建立后才挂上'
      : '[qqbot-suite] guard idle: 没有机器人工作区，也没有额外受管目录')
  } else if (boot.deny.length === 0) log('info', '[qqbot-suite] guard idle: empty deny list')
  else log('info', `[qqbot-suite] guard armed on ${boot.managed.join(', ')}: ${boot.deny.join(', ')}`)

  // 认群聊会话：正文带 `[昵称 (openid)]` 前缀的就是群。
  try {
    ctx.on('agent/inbox/inserted', (payload) => {
      if (!isGroupBody(payload?.message)) return
      if (markGroupAgent(payload?.agent)) log('info', `[qqbot-suite] agent ${payload.agent?.id ?? '?'} marked as group session`)
    }, { global: true })
  } catch (error) {
    log('warn', `[qqbot-suite] inbox events unavailable, group tool lock inactive: ${error instanceof Error ? error.message : String(error)}`)
  }

  // 群聊工具白名单：白名单之外的调用在 pre-execute 层直接拒绝。
  // 不用 tools.restrict：它只认「继承来的全局工具」，preset 注册的 web_search /
  // web_fetch 传进去会抛 unknown global tool（见 AGENTS.md §6.6）。
  try {
    const tools = ctx.tools ?? ctx.get('tools')
    if (tools !== undefined && typeof tools.guard === 'function') {
      ctx.effect(() => tools.guard((exec) => {
        // 所有 QQ 会话（群 + 私聊）的工具权限都在 pre-execute 层判定：
        // 全局禁用 → 群聊允许清单 / 私聊特权或允许清单，每次调用现读配置。
        // 不能只靠 tools.restrict()（它只管全局继承工具，preset 作用域工具会被静默漏掉），
        // 也不能只靠模型没看到工具——这里才是所有调用都必须过的真正闸口。
        const now = suite.current()
        const code = agentToolDenial(exec?.agent, exec?.name, now?.guard)
        let reason = code === undefined ? undefined : GROUP_DENY_REASON
        let pathViolation
        if (reason === undefined && isQqAgent(exec?.agent)) {
          // 目录边界：所有 QQ 会话一视同仁（群聊 / 普通私聊 / 私聊特权用户）。
          const workspace = typeof suite.effectiveWorkspace === 'function'
            ? suite.effectiveWorkspace()
            : (typeof suite.botWorkspace === 'function' ? suite.botWorkspace() : '')
          pathViolation = pathBoundaryViolation({
            toolName: exec?.name,
            arguments: exec?.arguments,
            workspace,
            extras: now?.guard?.extras ?? [],
            cwd: exec?.agent?.session?.header?.cwd,
            officialSendFile: typeof suite.officialSendFile === 'function' ? suite.officialSendFile() : undefined,
          })
          if (pathViolation !== undefined) reason = PATH_DENY_REASON
        }
        // 拒绝语也走设置页的提示词覆盖（复用 qqbotSuite.copy，不另开配置通道）。
        const denied = reason === undefined
          ? undefined
          : (typeof suite.copy === 'function' ? suite.copy(reason) : reason)
        if (pathViolation !== undefined) {
          try {
            suite.logDebug?.({
              reason: 'path-boundary',
              tool: typeof exec?.name === 'string' ? exec.name : '',
              code: pathViolation.code,
              path: pathViolation.path,
            })
          } catch {
            // 日志失败不影响拒绝
          }
        }
        // 只记群聊 agent 的读图调用：这个 guard 是全局的，GUI/私聊会话也会过，
        // 不筛就把「我在编辑器里看了张图」也记进机器人的日志了。
        const identity = sessionIdentities().get(exec?.agent)
        const inGroup = identity?.kind === 'group' || groupAgents().has(exec?.agent)
        if (denied === undefined && exec?.name === GROUP_IMAGE_TOOL && inGroup) {
          logImageRead(suite, exec)
        }
        return denied
      }), 'qqbot-suite:group-tools')
    } else {
      log('warn', '[qqbot-suite] tools.guard unavailable, group tool lock skipped')
    }
  } catch (error) {
    log('warn', `[qqbot-suite] group tool lock failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  /**
   * 把 QQ 会话挂进同名工作区。
   *
   * GUI 侧栏靠 `workspace.json` 里每个 workspace 的 sessionIds 显式列表；QQ bot
   * 走 `ctx.agents.create` 绕开了 GUI 建会话接口，所以 cwd 正确但不在任何
   * 工作区下面。这里在 agent 创建/恢复时补一次挂载。
   */
  const attachToWorkspace = async (agent, cwd) => {
    if (typeof cwd !== 'string' || cwd === '') return
    let registry
    try {
      registry = ctx.get('workspaceRegistry')
    } catch {
      return
    }
    if (registry === undefined || typeof registry.resolveByPath !== 'function') return
    const workspace = await registry.resolveByPath(cwd)
    if (workspace === undefined) return
    if (workspace.sessionIds?.includes(agent.session.id) === true) return
    await workspace.attachSession(agent.session.id)
    log('info', `[qqbot-suite] agent ${agent.id} attached to workspace ${workspace.path}`)
  }

  ctx.on('agent/created', async ({ agent }) => {
    const now = snapshot()
    const cwd = agent?.session?.header?.cwd

    // 不再按 cwd 命中受管目录就 markQqAgent：那会把同目录的 GUI 会话误标成 QQ 会话
    // 又拿不到会话身份，导致它的所有工具调用被判 unknown-session 拒绝。
    // QQ 会话身份只认 gate.js 从官方 getOrCreate 捕获的 noteQqSession()。

    try {
      await attachToWorkspace(agent, cwd)
    } catch (error) {
      // 会话头可能还没落盘，attach 会校验失败；等下次 resume 再补，不打断创建。
      log('warn', `[qqbot-suite] workspace attach skipped: ${error instanceof Error ? error.message : String(error)}`)
    }

    if (now.deny.length === 0) return
    try {
      // 模型侧工具列表隐藏只是 best effort；真正的闸口在 tools.guard pre-execute。
      if (!isQqAgent(agent)) return
      const tools = agent?.ctx?.tools
      if (tools === undefined || typeof tools.restrict !== 'function') {
        log('warn', `[qqbot-suite] agent ${agent?.id ?? '?'}: agent.ctx.tools unavailable, skip`)
        try {
          suite.noteDenyResult?.({
            at: Date.now(),
            agentId: agent?.id ?? '',
            applied: [],
            failed: now.deny.map((tool) => ({ tool, message: 'agent.ctx.tools 不可用' })),
          })
        } catch {
          // 同上：只是少了提示
        }
        return
      }
      const applied = []
      const failed = []
      for (const tool of now.deny) {
        try {
          tools.restrict({ deny: [tool] })
          applied.push(tool)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          failed.push({ tool, message })
          log('warn', `[qqbot-suite] cannot deny "${tool}": ${message}`)
        }
      }
      // 回写给设置页：名字写错 / 写成 scope-local 工具时 restrict 会抛错，
      // 以前只进 console warn，页面上看着像「已生效」。
      try {
        suite.noteDenyResult?.({ at: Date.now(), agentId: agent.id, applied, failed })
      } catch {
        // 旧服务对象没有这个方法就算了，不影响拦截
      }
      log('info', `[qqbot-suite] agent ${agent.id} @ ${cwd} restricted: ${applied.join(', ') || '(none)'}`)
    } catch (error) {
      log('warn', `[qqbot-suite] agent guard failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}

// 测试专用导出：只在设置了 QQBOT_SUITE_DEV=1 的进程里注入（`node dev/tests/run.mjs`），
// 正常运行（dsh 加载本包）时是 undefined。
export const __test = process.env.QQBOT_SUITE_DEV === '1'
  ? {
  isGroupBody,
  markGroupAgent,
  markQqAgent,
  noteQqSession,
  permissionDenial,
  agentToolDenial,
  groupDenyReason,
  qqFsDenyReason,
  groupAllowedTools,
  groupAgents: () => groupAgents(),
  qqAgents: () => qqAgents(),
  sessionIdentities: () => sessionIdentities(),
  DEFAULT_GROUP_TOOLS,
  DEFAULT_PRIVATE_TOOLS,
  GROUP_IMAGE_TOOL,
  GROUP_DENY_REASON,
  QQ_FS_DENIED_TOOLS,
  QQ_FS_DENY_REASON,
  }
  : undefined
