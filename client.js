/**
 * qqbot-suite 浏览器半边：在 Harness 设置里加一个「QQ 机器人套件」栏目。
 *
 * 一页管三件事：
 *   - 群聊唤醒：关键词模式 / 语义判断 / 全部放行，外加自定义唤醒词；
 *   - 工作区与工具防护：机器人 cwd、额外受管目录、禁用的全局工具；
 *   - 运行状态：自动识别的机器人名字、语义模型、最近一次判断。
 *
 * 视觉跟 Harness 自己的设置页对齐：
 *   - 控件一律优先用 Harness 内置的 UI 原语：Switch / Tag / Button / Pill / Menu /
 *     Input / CodeBlock / SegmentedControl / SegmentedTabs / Tooltip / 图标。
 *     它们由前端 bundle 注册在模块表里，可以 require 到，缺了就退回本地实现；
 *   - 自己写的只剩原语里**确实没有**的版式件（设置行、分组名、textarea、折叠块、
 *     三张模式卡、状态表），尺寸照抄 Harness 设置行：padding 16px 0、.5px 分隔线、
 *     14px/22px 标题 + 12px/18px 描述。
 *   - 为什么数字/文字输入用 Input 而不是 SettingsValueField：后者是「label 在上、
 *     全宽输入、hint 在下」的整字段版式，套到这一页会在每行标题下面再重复一次标题，
 *     并且丢掉「秒 / 分钟 / token」这些单位后缀；官方 ui-theme 的 FontSizeRow 也是
 *     「右侧紧凑数字 + 单位」，跟这里的行版式一致。
 *
 * 宿主路由：GET /api/qqbot-suite/state、POST /api/qqbot-suite/config。
 */
window.__ModuleLoader__.load({
  id: 'dsh-qqbot-suite',
  factory: (require) => {
    const react = require('react')
    const h = react.createElement

    // Harness 的内置 UI 原语。它在浏览器模块表里（不是 npm 依赖），
    // 所以只能 try 一次：拿不到就用本地等价物，页面绝不能因为这里挂掉。
    const ui = (() => {
      try {
        return require('@deepseek-ai/dsh-client-ui-primitives') ?? null
      } catch {
        return null
      }
    })()

    /**
     * 原语在不在，只看是不是空。
     * 别写 `typeof ui.X === 'function'`：宿主里 Button / Input 是 React.forwardRef 产出的
     * **对象**（`{ $$typeof, render }`），typeof 是 'object'，那样判会永远走兜底。
     * 设置页「数字框被撑到 240px、同一行的说明被挤成一条竖线」就是它把 Input
     * 判成了没有。函数组件和 forwardRef 对象都是合法元素类型，所以这里只判空。
     */
    const hasPrimitive = (name) => ui !== null && ui[name] !== null && ui[name] !== undefined

    const STATE_PATH = '/api/qqbot-suite/state'
    const CONFIG_PATH = '/api/qqbot-suite/config'
    const MODELS_PATH = '/api/qqbot-suite/models'
    const REPLAY_PATH = '/api/qqbot-suite/semantic/replay'
    const MARK_PATH = '/api/qqbot-suite/semantic/mark'
    // 「机器人名字」的自动获取：只在 bot_profile 开启时可用（服务端也会再校验一次）。
    const BOT_NAME_PATH = '/api/qqbot-suite/bot-name'
    // 群健康刷新：手动触发，服务端自己一分钟限一次（429 + retryAfterMs）。
    const HEALTH_PATH = '/api/qqbot-suite/health'
    // 冷场「立即回复」：把某个群最后一条消息按冷场链路现在就交给 agent。
    const IDLE_FIRE_PATH = '/api/qqbot-suite/idle/fire'
    // 图片重放管理「生效群聊」的勾选保存：只写 image.replay.groups 一个字段，勾选即存。
    const REPLAY_GROUPS_PATH = '/api/qqbot-suite/image-replay-groups'
    // 「允许使用 /」名单：刷新最近发言者 + 勾选保存（只写 slash.allowIds 一个字段）。
    const SENDER_REFRESH_PATH = '/api/qqbot-suite/sender-names/refresh'
    const SLASH_IDS_PATH = '/api/qqbot-suite/slash-allow-ids'

    /** 下拉里「手动填写」的哨兵值：不会和真实的 `provider/model` 撞。 */
    const MODEL_MANUAL = '__manual__'

    /**
     * 重放对象是从哪儿找到的（决定「当时判成什么」有多可信）。
     * 注意这**不是**「发出去的提示词是哪一版」——system 永远用当前模板，
     * 上下文能不能重拼看 `replayResult.requested.promptSource`。
     */
    const REPLAY_SOURCES = {
      judge: '本次运行期间最近一次判断',
      log: '语义日志中最近一次判断',
      history: '只剩聊天记录，上下文按聊天记录重建',
    }

    /**
     * 这次重放实际发出去的输入是哪一版：
     * current = 用记录里的结构化上下文 + 当前模板重拼；
     * recorded = 老日志没有结构化上下文，上下文只能原文照发。
     */
    const REPLAY_PROMPT_SOURCES = {
      current: 'system + 上下文都按当前模板重拼',
      recorded: '上下文用当时存下的原文（老日志没有结构化上下文，改模板不会重排）',
    }

    /**
     * 所有尺寸/颜色都对齐 Harness 自己的设置页（ui-theme 的 AppearanceRow /
     * FontSizeRow、locale 的 LanguageRow）：分隔线 .5px、行内边距 16px 0、
     * 控件高 36px、描述 12px。token 缺失时用浅色主题的字面值兜底。
     */
    const CSS = `
.qs-root {
  display: flex; flex-direction: column; max-width: 820px;
  padding: 4px 0 40px; color: var(--dsw-alias-label-primary, #0f1115);
  font-size: 14px; line-height: 22px;
}
.qs-head { display: flex; flex-direction: column; gap: 4px; padding-bottom: 4px; }
.qs-head h2 { margin: 0; font-size: 18px; font-weight: 500; line-height: 26px; letter-spacing: .1px; }
.qs-head p { margin: 0; color: var(--dsw-alias-label-tertiary, #81858c); font-size: 12px; line-height: 18px; }

/* 分组名：跟 Harness 的「外观」一样，是一行的开始，不带额外装饰。 */
.qs-sec {
  padding: 26px 0 2px; font-size: 14px; font-weight: 400; line-height: 22px;
  color: var(--dsw-alias-label-primary, #0f1115);
}
/* 页签下面紧跟的第一个分组名，不用再空出 26px（页签自己有一段留白）。 */
.qs-tabs + .qs-panel > .qs-sec { padding-top: 8px; }

.qs-row {
  display: flex; align-items: center; gap: 8px; padding: 16px 0;
  border-bottom: .5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08));
}
.qs-rowtext { display: flex; flex-direction: column; flex: 1; gap: 4px; min-width: 0; padding-right: 48px; }
.qs-row-stack { flex-direction: column; align-items: stretch; gap: 10px; }
.qs-row-stack .qs-rowtext { padding-right: 0; }
.qs-title { color: var(--dsw-alias-label-primary, #0f1115); font-size: 14px; font-weight: 400; line-height: 22px; }
.qs-desc { color: var(--dsw-alias-label-tertiary, #81858c); font-size: 12px; font-weight: 400; line-height: 18px; white-space: pre-line; }
.qs-ctrl { display: inline-flex; align-items: center; gap: 8px; flex: none; }
.qs-note { margin: 0; color: var(--dsw-alias-label-tertiary, #81858c); font-size: 12px; line-height: 18px; }
/* 「立即回复」失败原因：和 qs-field-err 同色，但要能换行（原因经常是一整句）。 */
.qs-note-err { margin: 0; color: var(--dsw-alias-state-error-primary, #b42318); font-size: 12px; line-height: 18px; white-space: pre-line; }
/* 保存条吸底：页签切来切去，保存按钮必须一直在手边。 */
.qs-foot {
  position: sticky; bottom: 0; z-index: 2;
  padding: 14px 0 4px;
  border-top: .5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08));
  background: var(--dsw-alias-bg-layer-2, #fff);
}

/* 大区页签：官方 SegmentedTabs 原样铺满内容列（它自己就是等分 grid）。 */
.qs-tabs { padding: 12px 0 2px; }

/* 三段选择：照抄 AppearanceRow 的 themeCube（圆角、内边距、选中态完全一致）。 */
.qs-cubes { display: flex; flex-wrap: wrap; align-items: stretch; gap: 8px; }
.qs-cube {
  box-sizing: border-box; flex: 180px; display: flex; flex-direction: column;
  justify-content: center; align-items: center; gap: 4px; padding: 26px 32px;
  border: .5px solid var(--dsw-alias-border-l4, rgba(0,0,0,.15));
  border-radius: var(--dsw-radius-xl, 12px); background: none; color: inherit;
  font: inherit; font-size: 14px; line-height: 22px; cursor: pointer;
}
.qs-cube:hover:not(.qs-cube-on) { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.qs-cube-on {
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  border-color: var(--dsw-static-neutral-bluish-400, #c9ced8);
}
.qs-cube-icon { display: inline-flex; }

/* 单选/数值：Harness 的 selector 胶囊（36px 高、bg-module-platform、圆角 md）。 */
.qs-select-wrap { position: relative; display: inline-flex; align-items: center; }
.qs-select {
  box-sizing: border-box; height: 36px; max-width: 100%; padding: 0 36px 0 14px;
  border: none; border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  color: var(--dsw-alias-label-primary, #0f1115);
  font: inherit; font-size: 14px; line-height: 22px; cursor: pointer;
  appearance: none; -webkit-appearance: none; outline: none;
}
.qs-select:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.qs-select:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: -2px;
}
.qs-chevron {
  position: absolute; right: 12px; pointer-events: none;
  color: var(--dsw-alias-label-tertiary, #81858c); display: inline-flex;
}
.qs-numwrap { display: inline-flex; align-items: center; gap: 8px; }
/* 数字字段外框：越界时下方多一行红字，不额外加描边（跟其余控件保持扁平）。 */
.qs-numfield { display: inline-flex; flex-direction: column; align-items: flex-end; gap: 4px; }
.qs-field-err {
  color: var(--dsw-alias-state-error-primary, #b42318);
  font-size: 12px; line-height: 16px; white-space: pre-line;
}
/* 单位后缀（秒 / 分钟 / 条 / token）：始终跟数字同一行。
   「分钟」两个汉字在 flex 里是可断行的（min-content 只有一个字宽），空间一紧就折成两行。 */
.qs-unit {
  color: var(--dsw-alias-label-secondary, #61666b);
  font-size: 14px; line-height: 22px;
  white-space: nowrap; flex: none;
}

/* 文字/数字输入一律用官方 Input 原语（外层 span 32px 描边框 + 内层无边框 input）。
   原语把 className 挂在**外层**，所以宽度、内层对齐只能由调用方这样补。 */
.qs-inputbox { width: 100%; }
.qs-grow { flex: 1; min-width: 0; }

/* 兜底输入框：只在拿不到 Input 原语时出现（数字框复用 .qs-numbox 的宽度）。
   保持套件原来的实底胶囊长相，缺原语时页面不至于散架。 */
.qs-input {
  box-sizing: border-box; width: 100%; min-width: 240px; height: 36px; padding: 0 12px;
  border: none; border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-module-platform, #f5f6f7);
  color: var(--dsw-alias-label-primary, #0f1115);
  font: inherit; font-size: 14px; line-height: 22px; outline: none;
}
.qs-input:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.qs-input:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: -2px;
}

/* 数字框：84px、居中、去掉 spinner。**必须写在 .qs-input 后面**——
   兜底路径渲染的是 <input class="qs-input qs-numbox">，两条规则同权重、顺序定胜负。
   写在前面会被 .qs-input 的 min-width:240px / width:100% 顶掉：一个数字框 240px，
   两个数字框（活跃时段）就是 500 多，同一行的说明被压成十几个字就断行。 */
.qs-numbox { box-sizing: border-box; width: 84px; min-width: 0; text-align: center; }
.qs-numbox input { width: 100%; text-align: center; font-variant-numeric: tabular-nums; }
.qs-numbox input::-webkit-outer-spin-button,
.qs-numbox input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
/* 越界：原语的描边在外层 span 上，用附加类点红；兜底路径没有描边，改成红字。 */
.qs-numbox.qs-numbox-bad { border-color: var(--dsw-alias-state-error-primary, #b42318); }
.qs-input.qs-numbox-bad { color: var(--dsw-alias-state-error-primary, #b42318); }

/* 只读展示框（机器人工作区）：文字颜色不变，框体给灰色底，别让用户以为是能改的输入项。
   官方 Input 原语的 className 挂外层 span（灰底给外层，内层 input 同色兜住透底）；
   原生兜底的 input 自己带 .qs-readonly——底色规则必须写在 .qs-input / .qs-input:hover
   之后（同权重靠顺序取胜），不然会被原 hover 底色顶掉。 */
.qs-readonly { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.qs-readonly.qs-input, .qs-readonly input {
  cursor: not-allowed;
  background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05));
}

/* 多行：Harness 的独立字段样式（.5px 描边 + 圆角 md），不叠胶囊底色。 */
.qs-textarea {
  box-sizing: border-box; width: 100%; min-height: 84px; padding: 8px 12px;
  border: .5px solid var(--dsw-alias-border-l4, rgba(0,0,0,.15));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, #0f1115);
  font: inherit; font-size: 13px; line-height: 20px; resize: vertical; outline: none;
}
.qs-textarea::placeholder, .qs-input::placeholder { color: var(--dsw-alias-label-caption, #9aa0a6); }
.qs-textarea:focus-visible {
  border-color: transparent;
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: -2px;
}
.qs-textarea-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }

.qs-status {
  display: grid; grid-template-columns: 108px minmax(0, 1fr); gap: 6px 16px;
  align-items: start; padding: 10px 0;
}
@media (max-width: 640px) { .qs-status { grid-template-columns: 1fr; gap: 2px 0; } }
.qs-status-key { color: var(--dsw-alias-label-tertiary, #81858c); font-size: 12px; line-height: 18px; padding-top: 1px; }
.qs-status-val { min-width: 0; overflow-wrap: anywhere; font-size: 13px; line-height: 20px; white-space: pre-line; }
.qs-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: var(--dsw-alias-label-secondary, #61666b); }

.qs-msg { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #81858c); }
.qs-msg-error { color: var(--dsw-alias-state-error-primary, #b42318); }
.qs-msg-ok { color: var(--dsw-alias-state-success-primary, #16794c); }
.qs-msg-warn { color: var(--dsw-alias-state-warn-primary, #9a6700); }
.qs-warn {
  margin: 0; padding: 9px 11px; border-radius: var(--dsw-radius-md, 8px);
  font-size: 12px; line-height: 18px; white-space: pre-line;
  color: var(--dsw-alias-state-warn-primary, #8a5a00);
  background: var(--dsw-alias-bg-module-platform, rgba(154,103,0,.08));
}
/* 标题/分组名后面的「?」说明钮：对齐 Harness 模型设置的原生 helpButton
   （16×16 圆环 + 0.5px 描边 + 字符 ?），气泡走官方 Tooltip（右侧弹出、点击钉住、挂到 body）。
   拿不到 Tooltip 原语时退回原生 title。 */
.qs-hint {
  display: inline-flex; align-items: center; justify-content: center;
  box-sizing: border-box; width: 16px; height: 16px; margin-left: 4px; padding: 0;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(0,0,0,.15));
  border-radius: 50%; corner-shape: round;
  background: transparent; vertical-align: -2px;
  color: var(--dsw-alias-label-tertiary, #81858c);
  font: inherit; font-size: 11px; line-height: 15px; text-align: center; cursor: help;
}
.qs-hint:focus-visible {
  color: var(--dsw-alias-label-primary, #0f1115);
  border-color: var(--dsw-alias-label-tertiary, #81858c);
}
@media (hover: hover) {
  .qs-hint:hover {
    color: var(--dsw-alias-label-primary, #0f1115);
    border-color: var(--dsw-alias-label-tertiary, #81858c);
  }
}
/* 给不转发 ref 的原语（如 Pill）包一层宿主 span，供官方 Tooltip 挂 ref 与事件。 */
.qs-tip-anchor { display: inline-flex; align-items: center; }

/* 语义调试 / 漏判标记 */
.qs-block { display: flex; flex-direction: column; gap: 10px; padding: 16px 0; border-bottom: .5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
.qs-block-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
/* 思考过程 / 提交给模型的原文：走官方 CodeBlock（自带语言条、复制按钮、代码底色）。
   它自己没有限高，长思考会把页面拉爆，所以外面套一层限高容器。 */
.qs-code { max-height: 320px; overflow: auto; border-radius: var(--dsw-radius-md, 8px); }
/* 兜底：拿不到 CodeBlock 时才用这个原生 pre。 */
.qs-reasoning {
  margin: 0; padding: 10px 12px; max-height: 320px; overflow: auto;
  border: .5px solid var(--dsw-alias-border-l4, rgba(0,0,0,.15));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-secondary, #61666b);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px; line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere;
}
.qs-details summary {
  cursor: pointer; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #81858c); list-style: none;
}
.qs-details summary::-webkit-details-marker { display: none; }
.qs-details summary::before { content: '▸ '; }
.qs-details[open] summary::before { content: '▾ '; }
.qs-misses {
  display: flex; flex-direction: column; max-height: 280px; overflow-y: auto;
  border-top: .5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08));
}
.qs-miss-row {
  display: flex; align-items: center; gap: 10px; padding: 7px 2px;
  border-bottom: .5px solid var(--dsw-alias-border-l1, rgba(0,0,0,.06));
}
.qs-miss-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
/* 机器人的回复只当上下文：底色区分、正文降一档，不给标记按钮。 */
.qs-miss-bot { background: var(--dsw-alias-bg-module-platform, rgba(0,0,0,.03)); }
.qs-miss-bot .qs-miss-text { color: var(--dsw-alias-label-tertiary, #81858c); }
/* 已经回过的消息：留着当「它在回哪句」的线索，但不给标记按钮（不是漏判）。 */
.qs-miss-answered .qs-miss-text { color: var(--dsw-alias-label-secondary, #61666b); }
.qs-miss-file {
  flex: none; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px; color: var(--dsw-alias-label-caption, #9aa0a6); cursor: help;
}
.qs-miss-time {
  flex: none; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px; color: var(--dsw-alias-label-tertiary, #81858c); font-variant-numeric: tabular-nums;
}
.qs-miss-sender {
  flex: none; max-width: 88px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c);
}
.qs-miss-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.qs-miss-note { flex: none; font-size: 11px; color: var(--dsw-alias-label-caption, #9aa0a6); cursor: help; }
/* 冷场触发的那一轮回复：普通回复是灰字「机器人」，这条多一个蓝色「冷场」标签。 */
.qs-miss-cold { color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.qs-mini {
  flex: none; height: 26px; padding: 0 10px; border-radius: var(--dsw-radius-sm, 6px);
  border: .5px solid var(--dsw-alias-border-l4, rgba(0,0,0,.15));
  background: none; color: var(--dsw-alias-label-secondary, #61666b);
  font: inherit; font-size: 12px; line-height: 18px; cursor: pointer;
}
.qs-mini:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05));
  color: var(--dsw-alias-label-primary, #0f1115);
}
.qs-mini[data-on="true"] {
  color: var(--dsw-alias-brand-primary, #0f1115);
  border-color: var(--dsw-alias-brand-primary, #0f1115);
}
.qs-mini:disabled { opacity: .5; cursor: default; }
.qs-empty { padding: 18px; text-align: center; color: var(--dsw-alias-label-tertiary, #81858c); font-size: 13px; }

/* 兜底控件：只在拿不到 Harness 原语时出现。 */
.qs-switch {
  box-sizing: border-box; position: relative; flex: none; width: 36px; height: 20px;
  padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3, #d4d7dc);
  cursor: pointer;
}
.qs-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary, #0f1115); }
.qs-switch-thumb {
  display: block; width: 16px; height: 16px; border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, #fff); transition: transform .15s ease;
}
.qs-switch[aria-checked="true"] .qs-switch-thumb { transform: translate(16px); }

/* 折叠块：默认收起的可选子系统与诊断区（冷场、语义诊断、提示词改写、运行状态）。
   收起时只占一行，summary 自带状态徽标；展开后才渲染行。 */
.qs-collapse {
  margin: 10px 0 4px; border: .5px solid var(--dsw-alias-border-l4, rgba(0,0,0,.15));
  border-radius: var(--dsw-radius-md, 8px);
}
.qs-collapse > summary {
  cursor: pointer; padding: 12px 16px; display: flex; align-items: center;
  justify-content: space-between; gap: 12px; list-style: none;
}
.qs-collapse > summary::-webkit-details-marker { display: none; }
.qs-collapse > summary::after { content: '▾'; font-size: 12px; opacity: .55; }
.qs-collapse[open] > summary::after { content: '▴'; }
.qs-collapse > summary .qs-desc { font-size: 12px; }
/* summary 左边：标题 + 一行补充（重放/标注/日志开关这类），窄屏时标题先不被压缩。 */
.qs-collapse-title { display: flex; align-items: baseline; gap: 8px; min-width: 0; flex: 1; flex-wrap: wrap; }
.qs-collapse-body { padding: 0 16px 8px; border-top: .5px solid var(--dsw-alias-border-l4, rgba(0,0,0,.12)); }
.qs-collapse-body > .qs-row:first-child { border-top: none; }
/* 折叠块里的小节名（运行状态内部分「模型与判断 / 生效配置 / 路径」）。 */
.qs-subsec { padding: 14px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #81858c); }

/* 三张模式卡下面的逐条说明：不占卡内空间，又能横向比较。 */
.qs-modes-desc { display: flex; flex-direction: column; gap: 2px; }
.qs-mode-name { color: var(--dsw-alias-label-secondary, #61666b); }
/* 起止时间同一行：两个数字框 + 一字线。 */
.qs-hours { display: inline-flex; align-items: flex-start; gap: 8px; }
.qs-prompt-body { padding: 8px 0 4px; }
/* 第一层：功能模块下拉。触发器照抄 locale 插件 LanguageRow 的 .selector
   （36px 胶囊、module-platform 底、radius-md、0 14px、14/22 字号）；
   浮层交给宿主 Menu 原语渲染，这里不画。 */
.qs-prompt-filters { display: flex; align-items: center; gap: 8px; margin: 4px 0 10px; }
.qs-prompt-filter-name { flex: 0 0 auto; font-size: 13px; color: var(--dsw-alias-label-secondary, #61666b); }
.qs-selector {
  box-sizing: border-box; display: inline-flex; align-items: center; gap: 12px;
  height: 36px; padding: 0 14px; border: none; border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 14px; line-height: 22px;
  cursor: pointer; max-width: 100%;
}
.qs-selector:hover { background: var(--dsw-alias-interactive-bg-hover); }
.qs-selector-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 原生 select 里 chevron 是绝对定位盖在右边缘的；胶囊里它要参与 flex 排布，
   颜色也跟随按钮文字（官方就是 currentColor 的普通图标）。 */
.qs-selector .qs-chevron { position: static; right: auto; color: inherit; flex: none; }
/* 第二层与第一层同款：都是宿主 Menu 的触发器胶囊，浮层由它渲染；
   两行之间只留 8px，别让两个下拉看着像两块独立设置。 */
.qs-prompt-filters + .qs-prompt-filters { margin-top: 0; }
.qs-prompt-editor { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
/* 编辑区抬头：完整名称 + 状态；窄屏折行，别让状态把名称挤没。 */
.qs-prompt-editor-head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; }
.qs-prompt-editor-name { font-size: 13px; font-weight: 500; min-width: 0; word-break: break-all; }
.qs-prompt-state { flex: 0 0 auto; font-size: 12px; opacity: .7; line-height: 19px; }
/* 已经改过的条目用星号标记：颜色提亮，避免只靠一个字符被漏看。 */
.qs-prompt-changed { opacity: 1; color: var(--dsw-alias-state-warn-primary, #8a5a00); }
.qs-prompt-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
/* 不可改清单：折叠展示，避免占常显高度。 */
.qs-prompt-locked { margin-top: 16px; border-top: .5px solid var(--dsw-alias-border-l4, rgba(0,0,0,.08)); padding-top: 10px; }
.qs-prompt-locked summary { font-size: 13px; cursor: pointer; }
.qs-prompt-locked ul { margin: 8px 0 0 18px; padding: 0; }
.qs-prompt-locked li { font-size: 12px; opacity: .75; line-height: 1.7; word-break: break-all; }
/* 「谨慎」提醒：只在选中带 caution 的条目时出现，不占常显高度。 */
.qs-caution { color: var(--dsw-alias-state-warn-primary, #8a5a00); }
/* 「去哪改」指路：默认收起，只在想弄清「这句为什么改不了」时才展开。 */
.qs-guide-fold { margin: 0 0 12px; }
.qs-guide-fold > summary { font-size: 12px; cursor: pointer; color: var(--dsw-alias-label-secondary, #61666b); }
.qs-guide-fold[open] > summary { margin-bottom: 8px; }
.qs-guide-fold .qs-guide { margin: 0; }
/* 「去哪改」指路：两条不在这里生效的东西，给出去处，免得在白填的地方反复试。 */
.qs-guide { display: flex; flex-direction: column; gap: 6px; margin: 0 0 12px; padding: 10px 12px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-module-platform, #f5f6f7); }
.qs-guide-row { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 12px; line-height: 18px; }
.qs-guide-key { flex: none; min-width: 108px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); }
.qs-guide-val { flex: 1; min-width: 220px; color: var(--dsw-alias-label-secondary, #61666b); }
`

    const MODES = [
      {
        value: 'keywords',
        name: '关键词 / @ / 引用',
        short: '关键词',
        desc: '只在这条消息 @ 了机器人、引用了机器人的话、或叫到名字/唤醒词时才回。',
        icon: 'IconPinOutlineRegular',
      },
      {
        value: 'semantic',
        name: '语义判断',
        short: '语义',
        desc: '没有提到机器人名字与唤醒词时，让模型结合群聊上下文判断是不是在跟机器人说话。',
        icon: 'IconThinkOutlineRegular',
      },
      {
        value: 'all',
        name: '全部放行',
        short: '全放行',
        desc: '官方插件设置。所有消息直接发送给机器人。',
        icon: 'IconSendOutlineRegular',
      },
    ]

    /**
     * 大区页签：**固定四个**，不随回复模式增减。
     *
     * 分法按用户要回答的四问，不按代码模块：
     *   回复与节奏 —— 它什么时候说话（叫它什么 / 模式 / 连发 / 冷场 / 超时）
     *   消息与上下文 —— 它看到什么、发出去什么样（图片 / 缓存 / 群聊上下文 / 回复类型）
     *   语义判断 —— 它怎么判断（模型 / 预算 / 判断用上下文 / 诊断）
     *   权限与运行 —— 谁能指挥它、它在哪跑（斜杠名单 / 工作区 / 提示词 / 状态）
     *
     * 语义判断以前只在语义模式下出现，切走要弹确认、还会把没保存的参数一起丢掉；
     * 改成常驻后那套「丢弃确认」整段删掉了，见 requestMode。
     *
     * id / panelId 是给 SegmentedTabs 用的：它把 item.id 放在页签按钮上、
     * 把 item.panelId 填进 aria-controls。四个页签共用下面那一个 tabpanel，
     * 所以 panelId 指向同一个固定 id，无障碍引用才不会指向不存在的节点。
     */
    const TABS = [
      { value: 'rhythm', label: '回复与节奏', id: 'qs-tab-rhythm', panelId: 'qs-panel' },
      { value: 'contents', label: '消息与上下文', id: 'qs-tab-contents', panelId: 'qs-panel' },
      { value: 'semantic', label: '语义判断', id: 'qs-tab-semantic', panelId: 'qs-panel' },
      { value: 'runtime', label: '权限与运行', id: 'qs-tab-runtime', panelId: 'qs-panel' },
    ]

    const IMAGE_MODES = [
      { value: 'ignore', label: '不接收图片' },
      { value: 'placeholder', label: '接收图片，但只显示图片字样' },
      { value: 'agent', label: '模型自行读图' },
    ]
    const IMAGE_MODE_LABELS = {
      ignore: '不读图',
      placeholder: '只留占位符',
      agent: '模型识别',
    }
    // 会话内图片重放管理（后端 config.js: IMAGE_REPLAY_MODES）。默认关。
    const REPLAY_MODES = [
      { value: 'off', label: '关闭' },
      { value: 'all', label: '所有群聊生效' },
      { value: 'groups', label: '指定群聊生效' },
    ]

    // 冷场模式（后端 config.js / idle.js：IDLE_MODES）。三种共用同一个触发器，
    // 区别只在触发后的动作；只有 chain 里「接上」和「找话题」先后生效。
    const IDLE_MODES = [
      { value: 'recall', label: '接上：补回被拦下的那条' },
      { value: 'chat', label: '找话题：让 Agent 自己开话头' },
      { value: 'chain', label: '接上后没人接，再找话题' },
    ]
    const IDLE_MODE_LABELS = {
      recall: '只接上',
      chat: '只找话题',
      chain: '接上后找话题',
    }

    // 回复的消息类型（后端 config.js: REPLY_FORMATS）。auto 是「按正文判断」。
    const REPLY_FORMAT_OPTIONS = [
      { value: 'auto', label: '自动（特殊消息使用markdown格式发送）' },
      { value: 'text', label: '纯文本格式（兼容TIM以及经典版QQ）' },
      { value: 'markdown', label: 'Markdown格式（支持多种样式）' },
    ]

    // 群历史投放方式（后端 config.js: HISTORY_MODES）。body 是现状。
    // 浏览器 bundle 引不到后端模块，白名单在这里再抄一份，跟 REPLY_FORMATS 同理。
    const HISTORY_MODE_OPTIONS = [
      { value: 'body', label: '拼进正文（默认，现状行为）' },
      { value: 'hybrid', label: '注入历史（正文只留本次消息）' },
      { value: 'inject', label: '全部注入（实验性，会改变 agent 看到消息的方式）' },
    ]

    const EFFORTS = [
      { value: 'off', label: '关闭思考（推荐）' },
      { value: 'low', label: '低' },
      { value: 'high', label: '高' },
      { value: 'max', label: '最高' },
      { value: 'auto', label: '使用模型默认值' },
    ]

    const toList = (text) => String(text ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')

    // 展示型分段文案：一段一项，'' 表示空行；渲染交给 pre-line 容器。
    const lines = (...parts) => parts.flat().join('\n')

    /** 列表里的时间戳：一律「月-日 时:分」，跨天看也不会错位。 */
    function fmtAt(at) {
      if (!Number.isFinite(at) || at <= 0) return '—'
      const date = new Date(at)
      if (Number.isNaN(date.getTime())) return '—'
      const pad = (value) => String(value).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function decisionLabel(decision) {
      if (decision === null || decision === undefined) return '暂无'
      const reasons = {
        mention: '@ 了机器人',
        'quote-bot': '引用机器人',
        'wake-word': '叫到名字/唤醒词',
        'slash-command': '斜杠命令',
        private: '私聊',
        all: '全部放行',
        'semantic-yes': '语义判断：在叫它',
        'semantic-no': '语义判断：没叫它',
        'semantic-error': '语义判断失败',
        'group-image': '群聊图片拦截',
        'group-image-only': '纯图片消息',
        'bot-echo': '机器人自己的回声',
        'no-match': '没叫它',
      }
      const label = reasons[decision.reason] ?? String(decision.reason ?? '未知').replace(/^semantic-error:.*/, '语义判断失败')
      const action = decision.allow === true ? '放行' : '忽略'
      const when = typeof decision.at === 'number' ? new Date(decision.at).toLocaleTimeString() : ''
      const text = decision.text ? ` · ${decision.text}` : ''
      const images = decision.images === 'blocked'
        ? ' · 图片拦截'
        : typeof decision.images === 'string' && decision.images.startsWith('stripped:')
          ? ` · 图片已丢弃(${decision.images.slice('stripped:'.length)})`
          : ''
      const error = typeof decision.error === 'string' && decision.error !== ''
        ? ` · ${decision.error.slice(0, 120)}`
        : ''
      const slash = decision.slash === 'filtered' ? ' · 已去掉行首 /' : ''
      return `${label} → ${action}${images}${slash}${text}${error}${when ? `（${when}）` : ''}`
    }

    function verdictLabel(value) {
      const labels = { yes: '在叫它', no: '没叫它', unknown: '没按格式', error: '调用失败' }
      return labels[value] ?? String(value ?? '未知')
    }

    /**
     * 一条「冷场主动发言」的说明。
     *
     * 这条链路**不经过语义判定**（见 dev/AGENTS.md §6.14），所以这里说的
     * `ok` 是「有没有真的发到群里」，跟「该不该回」是两件事，别和上周的判定混着看。
     */
    function idleRowLabel(item) {
      // 沉默记录（出站拦截）：Agent 自己决定不说，不是故障。
      // 保留 reason 和被拦下的原文方便排查，细节看 debug.log。
      if (item?.kind === 'drop') {
        const reason = typeof item?.reason === 'string' && item.reason !== '' ? item.reason : '未知'
        const dropText = typeof item?.text === 'string' && item.text !== '' ? ` 「${item.text}」` : ''
        return `机器人选择沉默 · ${reason}${dropText}`
      }
      // 链式第二步（补回发过、没人接、再找话题）单独认出来，不然事后分不清
      // 「冷场找的话」和「接完话没人接又找的」。
      const kind = item?.kind === 'missed'
        ? '回复被语义拦截的消息'
        : item?.kind === 'chat'
          ? (item?.reason === 'chain' ? '接话没人接，找话题' : '找话题')
          : '主动发言'
      // 手动点「立即回复」的那几次要认出来，否则事后分不清「它自己开的口」和「我让它开的口」。
      const by = item?.trigger === 'manual' ? '（手动）' : ''
      // `ok` 只表示「这一轮成功交给了 Agent」，后面说不说、说什么由它自己定
      // （空输出、被拦下的占位符会另记一条「机器人选择沉默」）。不能写「已发出」，
      // 否则后面拼的原消息会被读成 Agent 发出去的话。
      const outcome = item?.ok === true ? '已唤起 Agent' : `没发出去（${item?.reason ?? '未知'}）`
      const who = typeof item?.name === 'string' && item.name !== ''
        ? item.name
        : (typeof item?.sender === 'string' ? item.sender : '')
      // `who` / `text` 是触发这次冷场的**群友原消息**，不是 Agent 说的话。
      // 行内 `qs-status-val` 是 white-space: pre-line，所以这里的 `\n` 会真换行：
      // 触发类型和结果在第一行，`原消息` 紧跟在后面，发送者和原文换到下一行，
      // 避免原消息被读成 Agent 说的话。
      const hasText = typeof item?.text === 'string' && item.text !== ''
      const source = who === '' && !hasText
        ? ''
        : ` · 原消息\n${who}${hasText ? `${who === '' ? '' : ' '}「${item.text}」` : ''}`
      return `${kind}${by} · ${outcome}${source}`
    }

    // ── 内置原语 + 兜底 ───────────────────────────────────────────────
    // 签名（当前 DSH 版本）：
    //   Switch  { checked, onChange(next), label, title }
    //   Tag     { tone: outline|neutral|quiet|success|info|warning|danger }
    //   Button  { variant: primary|ghost|outline|toolbar|icon, size: md|sm, disabled, onClick }
    //   Pill    { active, onClick, children }（有 onClick 才是 button，否则是 span）
    //   Menu    { open, anchor(元素), items:[{id,label}], selectedId, onSelect(id), onClose, align, portal }
    //   Input   { value, onChange, type, className(挂在外层 span 上), ...rest 给内层 input }
    //   CodeBlock { code, lang, wrap, showHeader, copyLabel, copiedLabel }
    // 图标组件吃 { size, className }。
    function Icon(name, size) {
      const component = ui?.[name]
      if (component === undefined || component === null) return null
      return h(component, { size: size ?? 16 })
    }

    function Chevron() {
      const component = Icon('IconChevronDownOutlineRegular', 16)
      return h('span', { className: 'qs-chevron', 'aria-hidden': 'true' }, component)
    }

    function Toggle(props) {
      const tip = typeof props.title === 'string' ? props.title : ''
      const useTooltip = tip !== '' && hasPrimitive('Tooltip')
      const nativeTitle = hasPrimitive('Tooltip') ? undefined : props.title
      const node = hasPrimitive('Switch')
        ? h(ui.Switch, {
            checked: props.checked === true,
            onChange: (next) => props.onChange(next),
            label: props.label ?? '',
            title: nativeTitle,
          })
        // 兜底：和内置 Switch 同样的几何（36×20、thumb 16）与 aria 语义。
        : h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': props.checked === true,
            'aria-label': props.label ?? '',
            title: nativeTitle,
            className: 'qs-switch',
            onClick: () => props.onChange(props.checked !== true),
          }, h('span', { className: 'qs-switch-thumb', 'aria-hidden': 'true' }))
      if (!useTooltip) return node
      // ui.Switch 是不转发 ref 的普通函数组件，外层套宿主 span 给 Tooltip 当锚点。
      return withTip(h('span', { className: 'qs-tip-anchor' }, node), tip, { openOnClick: false })
    }

    function Tag(props) {
      if (hasPrimitive('Tag')) {
        return h(ui.Tag, { tone: props.tone ?? 'neutral' }, props.children)
      }
      return h('span', { className: 'qs-msg' }, props.children)
    }

    function Segmented(props) {
      if (hasPrimitive('SegmentedControl')) {
        return h(ui.SegmentedControl, {
          id: props.id,
          value: props.value,
          options: props.options,
          onChange: props.onChange,
          label: props.label,
        })
      }
      return h(Select, {
        id: props.id,
        value: props.value,
        options: props.options,
        onChange: props.onChange,
        ariaLabel: props.label,
      })
    }

    /**
     * 大区页签。官方 SegmentedTabs 自带 role=tablist、方向键/Home/End 切换、
     * 滑动指示块；格子数是按 items.length 算的，所以条数可以跟着模式变。
     * 拿不到原语就退回下拉，绝不让页面挂掉。
     */
    function Tabs(props) {
      const body = hasPrimitive('SegmentedTabs')
        ? h(ui.SegmentedTabs, {
            items: props.items,
            value: props.value,
            onChange: props.onChange,
            label: props.label,
          })
        : h(Select, {
            value: props.value,
            options: props.items.map((item) => ({ value: item.value, label: item.label })),
            onChange: props.onChange,
            ariaLabel: props.label,
          })
      return h('div', { className: 'qs-tabs' }, body)
    }

    // ── 版式零件 ─────────────────────────────────────────────────────

    /** 设置行：左边标题 + 描述，右边控件。stacked 时控件/内容占满下一行。 */
    function Row(props) {
      const title = Array.isArray(props.title) ? props.title : [props.title]
      const desc = props.desc === undefined || props.desc === null
        ? null
        : (Array.isArray(props.desc) ? props.desc : [props.desc])
      return h('div', { className: `qs-row${props.stacked ? ' qs-row-stack' : ''}` },
        h('div', { className: 'qs-rowtext' },
          h('span', { className: 'qs-title' },
            ...title,
            props.star ? h(Star) : null,
            props.hint ? h(Hint, { text: props.hint, label: props.hintLabel ?? (typeof title[0] === 'string' ? `${title[0]}：详细说明` : '详细说明') }) : null
          ),
          desc === null ? null : h('span', { className: 'qs-desc' }, ...desc)
        ),
        props.control ? h('div', { className: 'qs-ctrl' }, props.control) : null,
        props.children ?? null
      )
    }

    /** 原需星号标注的项：与行 hint 共用同款「?」说明钮，说明改完要 /new 重开会话才生效。 */
    function Star() {
      return h(Hint, {
        text: '在群聊中@机器人发送 /new 指令重开会话后生效',
        label: '重开会话后生效：详细说明',
      })
    }

    /**
     * 标题/分组名后面的「?」：照抄 Harness 模型设置的原生 helpButton + Tooltip 组合
     * （右侧弹出、悬停/聚焦零延迟、点一下钉住气泡、气泡挂到 body 不被滚动容器裁掉）。
     * 拿不到 Tooltip 原语就退回原生 title，保证说明永远读得到。
     */
    function Hint(props) {
      const text = props.text ?? ''
      if (hasPrimitive('Tooltip')) {
        return h(ui.Tooltip, {
          label: text,
          side: 'right',
          delayMs: 0,
          focusDelayMs: 0,
          portal: true,
          openOnClick: true,
        }, h('button', {
          type: 'button',
          className: 'qs-hint',
          'aria-label': props.label ?? '详细说明',
        }, '?'))
      }
      return h('button', {
        type: 'button',
        className: 'qs-hint',
        title: text,
        'aria-label': props.label ?? '详细说明',
      }, '?')
    }

    /**
     * 给非「?」入口（状态徽标、标签、操作按钮）挂官方深色 Tooltip。
     * anchor 必须是能接 ref 和鼠标/焦点事件的元素（原生标签或 forwardRef 原语）；
     * 普通函数组件先包一层 .qs-tip-anchor 宿主 span。拿不到 Tooltip 原语时原样返回，
     * 由调用方保留在元素上的原生 title 兜底。
     */
    function withTip(anchor, text, opts) {
      if (text === undefined || text === null || text === '' || !hasPrimitive('Tooltip')) return anchor
      return h(ui.Tooltip, {
        ...(anchor.key !== null && anchor.key !== undefined ? { key: anchor.key } : {}),
        label: text,
        side: (opts && opts.side) || 'top',
        delayMs: 0,
        focusDelayMs: 0,
        portal: true,
        maxWidth: 340,
        openOnClick: opts?.openOnClick === true,
      }, anchor)
    }

    /** 分组标题：对应 Harness 设置页里的「外观」那一行；有 hint 时在标题右侧放同款「?」说明钮。 */
    function GroupTitle(props) {
      return h('div', { className: 'qs-sec' },
        props.title,
        props.hint ? h(Hint, {
          text: props.hint,
          label: typeof props.title === 'string' ? `${props.title}：详细说明` : '详细说明',
        }) : null
      )
    }

    /**
     * 折叠块：给「默认关的可选功能」和「只读诊断区」用。
     *
     * 原生 details，收起时只占一行；summary 右边带一个状态徽标（已开启 / 已覆盖 N 项 /
     * 正常），不展开也知道里面什么状态。只在内容长且不需要常看的地方用，
     * 别拿它当分组的替代——分组名才是扫读的主干。
     */
    function Collapse(props) {
      return h('details', { className: 'qs-collapse', open: props.open === true ? true : undefined },
        h('summary', null,
          h('span', { className: 'qs-collapse-title' },
            h('span', { className: 'qs-title' }, props.title),
            props.note ? h('span', { className: 'qs-desc' }, props.note) : null
          ),
          props.badge ? h(Tag, { tone: props.tone ?? 'neutral' }, props.badge) : null
        ),
        h('div', { className: 'qs-collapse-body' }, props.children)
      )
    }

    /**
     * 操作按钮：一律走官方 Button（primary = 保存这类主操作，outline = 页内小操作）。
     * 官方的 outline+sm 就是 28px 高、0 10px 内边距、.5px 内描边，和以前手写的
     * .qs-mini 几乎重合，所以这次换过去没有版式变化。拿不到原语才退回 .qs-mini。
     */
    function ActionButton(props) {
      const tip = typeof props.title === 'string' ? props.title : ''
      // 有官方 Tooltip 时不再把 title 透传给 button，避免系统原生气泡和深色气泡同时弹。
      const nativeTitle = hasPrimitive('Tooltip') ? undefined : props.title
      const node = hasPrimitive('Button')
        ? h(ui.Button, {
            variant: props.variant ?? 'primary',
            size: props.size,
            disabled: props.disabled === true,
            title: nativeTitle,
            onClick: props.onClick,
          }, props.children)
        : h('button', {
            type: 'button',
            className: 'qs-mini',
            title: nativeTitle,
            disabled: props.disabled === true,
            onClick: props.onClick,
          }, props.children)
      return withTip(node, tip, { openOnClick: false })
    }

    /**
     * 按下态的标签按钮（「该回 / 不回」这种再点一次取消的）。
     * 官方 Pill 自带 interactive + active 两态（active = 描边 + 提亮），正是这里要的语义，
     * 不必再拿一个 button 手写 data-on 描边。
     */
    function PressedPill(props) {
      const tip = typeof props.title === 'string' ? props.title : ''
      const useTooltip = tip !== '' && hasPrimitive('Tooltip')
      const nativeTitle = hasPrimitive('Tooltip') ? undefined : props.title
      const node = hasPrimitive('Pill')
        ? h(ui.Pill, {
            active: props.active === true,
            disabled: props.disabled === true,
            title: nativeTitle,
            'aria-pressed': props.active === true,
            onClick: props.onClick,
          }, props.children)
        : h('button', {
            type: 'button',
            className: 'qs-mini',
            'data-on': props.active === true,
            'aria-pressed': props.active === true,
            disabled: props.disabled === true,
            title: nativeTitle,
            onClick: props.onClick,
          }, props.children)
      if (!useTooltip) return node
      // ui.Pill 是不转发 ref 的普通函数组件，外层套宿主 span 给 Tooltip 当锚点。
      return withTip(h('span', { className: 'qs-tip-anchor' }, node), tip, { openOnClick: false })
    }

    /**
     * 下拉：官方 Menu（浮层、勾选、Esc / 点外部关闭、键盘导航都是它的），
     * 触发器沿用 locale 插件 LanguageRow 的 .selector 胶囊。受控组件，open 由这里给。
     * 没有 Menu 原语时退回原生 select —— 少一个浮层，但下拉本身还能用。
     */
    function MenuSelect(props) {
      const [open, setOpen] = react.useState(false)
      if (!hasPrimitive('Menu')) return h(Select, props)
      const current = props.options.find((item) => item.value === props.value)
      const anchor = h('button', {
        id: props.id,
        type: 'button',
        className: 'qs-selector',
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        'aria-label': props.ariaLabel,
        onClick: () => setOpen((value) => !value),
      },
        h('span', { className: 'qs-selector-text' }, current?.label ?? ''),
        Chevron())
      return h(ui.Menu, {
        open,
        anchor,
        items: props.options.map((item) => ({ id: item.value, label: item.label })),
        selectedId: props.value,
        onSelect: (next) => {
          setOpen(false)
          props.onChange(next)
        },
        onClose: () => setOpen(false),
        align: 'start',
        portal: true,
      })
    }

    function Select(props) {
      return h('span', { className: 'qs-select-wrap' },
        h('select', {
          id: props.id,
          className: 'qs-select',
          value: props.value,
          'aria-label': props.ariaLabel,
          onChange: (event) => props.onChange(event.target.value),
        }, ...props.options.map((item) => h('option', { key: item.value, value: item.value }, item.label))),
        Chevron()
      )
    }

    /**
     * 单行输入：官方 Input 原语（外层 32px 描边框 + 内层无边框 input）。
     * 4 个用点都在这，宽度靠 wrapClass（.qs-inputbox 铺满 / .qs-grow 撑满剩余）。
     */
    function TextInput(props) {
      const shared = {
        id: props.id,
        type: props.type ?? 'text',
        value: props.value,
        placeholder: props.placeholder,
        maxLength: props.maxLength,
        spellCheck: props.spellCheck,
        autoComplete: 'off',
        'aria-label': props.ariaLabel,
        onChange: props.onChange,
        // 只读展示用：readOnly 挡编辑，disabled 交给浏览器/主题出置灰样式；
        // 宿主 Input 原语把多余属性透传给内层 input，原生兜底同吃。
        ...(props.readOnly === true ? { readOnly: true } : {}),
        ...(props.disabled === true ? { disabled: true } : {}),
      }
      if (hasPrimitive('Input')) {
        return h(ui.Input, { ...shared, className: props.wrapClass })
      }
      return h('input', {
        ...shared,
        className: `qs-input${props.wrapClass === undefined ? '' : ` ${props.wrapClass}`}`,
      })
    }

    function NumberField(props) {
      // 越界就地提示，不等到保存：输入框描边变红 + 下方一行「超出 min–max」。
      // 留空或非数字不在这里判（保存时按默认值兜底），只提示真的越界的值。
      const text = props.value === null || props.value === undefined ? '' : String(props.value).trim()
      const number = Number(text)
      const invalid = text !== '' && Number.isFinite(number) && (number < props.min || number > props.max)
      // 越界原因要给读屏接上：原来的 aria-invalid 只说明「错了」，说不出错在哪。
      const errId = `${props.id}-err`
      const shared = {
        id: props.id,
        type: 'number',
        min: props.min,
        max: props.max,
        step: props.step,
        value: props.value,
        'aria-invalid': invalid ? 'true' : undefined,
        'aria-describedby': invalid ? errId : undefined,
        onChange: (event) => props.onChange(event.target.value),
      }
      return h('span', { className: 'qs-numfield' },
        h('span', { className: 'qs-numwrap' },
          hasPrimitive('Input')
            ? h(ui.Input, { ...shared, className: `qs-numbox${invalid ? ' qs-numbox-bad' : ''}` })
            : h('input', { ...shared, className: `qs-input qs-numbox${invalid ? ' qs-numbox-bad' : ''}` }),
          props.unit ? h('span', { className: 'qs-unit' }, props.unit) : null
        ),
        invalid
          ? h('span', { id: errId, className: 'qs-field-err' }, `超出 ${props.min}–${props.max}，请重新输入`)
          : null
      )
    }

    /**
     * 长文本（思考过程 / 提交给模型的 system + prompt）：官方 CodeBlock，
     * 白得语言条和复制按钮；外面套 .qs-code 限高，免得长思考把设置页拉爆。
     */
    function CodeText(props) {
      if (hasPrimitive('CodeBlock')) {
        return h('div', { className: 'qs-code' },
          h(ui.CodeBlock, {
            code: props.code,
            lang: props.lang,
            wrap: true,
            copyLabel: '复制',
            copiedLabel: '已复制',
          })
        )
      }
      return h('pre', { className: 'qs-reasoning' }, props.code)
    }

    function ModeCube(props) {
      const selected = props.value === props.current
      const icon = Icon(props.icon, 20)
      return h('button', {
        type: 'button',
        role: 'radio',
        'aria-checked': selected,
        'aria-label': props.label,
        className: `qs-cube${selected ? ' qs-cube-on' : ''}`,
        onClick: () => props.onSelect(props.value),
      },
        icon === null ? null : h('span', { className: 'qs-cube-icon', 'aria-hidden': 'true' }, icon),
        h('span', null, props.name)
      )
    }

    function SettingsSection() {
      const [state, setState] = react.useState(null)
      const [mode, setMode] = react.useState('keywords')
      const [botName, setBotName] = react.useState('')
      // self 子插件（qqbot_bot_profile）是否启用——插件页面控制，设置页只读不动它。
      const [selfActive, setSelfActive] = react.useState(false)
      const [botNameFetchBusy, setBotNameFetchBusy] = react.useState(false)
      // 「自动获取」的就地提示：拿到名字 / 失败原因都显示在这一行下面，不占用底部保存条。
      const [botNameNote, setBotNameNote] = react.useState(null)
      // 群健康：缓存值 + 刷新中 + 就地提示（限流 / 失败原因）。
      const [health, setHealth] = react.useState(null)
      const [healthBusy, setHealthBusy] = react.useState(false)
      const [healthNote, setHealthNote] = react.useState(null)
      // 「最近的主动发言」手动刷新：只换那一列，不动表单。
      const [idleRefreshBusy, setIdleRefreshBusy] = react.useState(false)
      // 「立即回复」：选哪个群、正在发、上一次的结果。
      const [idleGroupPick, setIdleGroupPick] = react.useState('')
      const [idleFireBusy, setIdleFireBusy] = react.useState(false)
      const [idleFireNote, setIdleFireNote] = react.useState(null)
      const [wakeWords, setWakeWords] = react.useState('')
      const [slashIds, setSlashIds] = react.useState('')
      // 「允许使用 /」勾选列表：本地发言者记录（state.senderNames 下发）+ 刷新 / 保存的就地提示。
      const [senderNames, setSenderNames] = react.useState([])
      const [senderBusy, setSenderBusy] = react.useState(false)
      const [senderNote, setSenderNote] = react.useState(null)
      const [slashSaveBusy, setSlashSaveBusy] = react.useState(false)
      const [slashSaveNote, setSlashSaveNote] = react.useState(null)
      const [imageMode, setImageMode] = react.useState('placeholder')
      // 回复消息类型：auto = 按正文判断（默认），text / markdown = 不判断。
      const [replyFormat, setReplyFormat] = react.useState('auto')
      const [debug, setDebug] = react.useState(false)
      const [maxHistory, setMaxHistory] = react.useState('12')
      // 判定时「隔多久算换了话题」（分钟）：聊天记录带时间，间隔超过它就不再套用
      // 「紧跟着它说话的短反应算 YES」。默认 30，跟后端 DEFAULT_CONFIG 一致。
      const [staleMinutes, setStaleMinutes] = react.useState('30')
      const [maxFiles, setMaxFiles] = react.useState('100')
      // 历史图片召回：相邻间隔超过多少分钟算两批、单轮最多给 agent 几张。
      const [recallGap, setRecallGap] = react.useState('1')
      const [recallMax, setRecallMax] = react.useState('4')
      // 会话内图片重放管理（强力管理）：三档开关 + 生效群 ID 清单 + 重放窗口大小。
      // 默认关；keep 默认 15 与后端 DEFAULT_CONFIG 一致。
      const [replayMode, setReplayMode] = react.useState('off')
      const [replayGroups, setReplayGroups] = react.useState('')
      const [replayKeep, setReplayKeep] = react.useState('15')
      // 「生效群聊」勾选列表：本地群名记录（state.groupNames 下发）+ 刷新 / 保存的就地提示。
      // replaySaveBusy 勾选期间全局禁用：两次保存写同一个 settings.json，串行最省心。
      const [groupNames, setGroupNames] = react.useState([])
      const [replayNamesBusy, setReplayNamesBusy] = react.useState(false)
      const [replayNamesNote, setReplayNamesNote] = react.useState(null)
      const [replaySaveBusy, setReplaySaveBusy] = react.useState(false)
      const [replaySaveNote, setReplaySaveNote] = react.useState(null)
      const [histMode, setHistMode] = react.useState('body')
      const [histWindow, setHistWindow] = react.useState('20')
      const [histChars, setHistChars] = react.useState('2000')
      const [histPersist, setHistPersist] = react.useState(true)
      const [histMark, setHistMark] = react.useState(true)
      // 多条消息合并：开着才显示间隔时长（秒）。默认关，跟后端 DEFAULT_CONFIG 一致。
      const [mergeOn, setMergeOn] = react.useState(false)
      const [mergeSeconds, setMergeSeconds] = react.useState('10')
      // 冷场主动发言：最后一条是被语义判「不回」的那条、且安静超过 idleMinutes 分钟，才触发。
      // 分钟数上限锁死 30（后端 LIMITS.idleMinutes），超过就要 resume 被回收的会话。
      const [idleOn, setIdleOn] = react.useState(false)
      const [idleMode, setIdleMode] = react.useState('recall')
      const [idleMinutes, setIdleMinutes] = react.useState('10')
      // 链式找话题的等待（分钟）：从「接上」触发起算，只有 chain 模式用到。
      const [idleChatMinutes, setIdleChatMinutes] = react.useState('15')
      // 两次主动发言的最小间隔（分钟），默认 60。调小 = 允许更频繁开头。
      const [idleCooldown, setIdleCooldown] = react.useState('60')
      const [idleDaily, setIdleDaily] = react.useState('3')
      // 每天找话题上限：chat 模式与 chain 第二步共用，与接上的额度分开记。
      const [idleChatDaily, setIdleChatDaily] = react.useState('2')
      const [idleHourStart, setIdleHourStart] = react.useState('9')
      const [idleHourEnd, setIdleHourEnd] = react.useState('24')
      const [idleCatchUp, setIdleCatchUp] = react.useState(true)
      const [timeoutMs, setTimeoutMs] = react.useState('8000')
      // 判断模型：'' = 跟随默认模型，'provider/model' = 指定，MODEL_MANUAL = 用手填的那串。
      const [modelPick, setModelPick] = react.useState('')
      const [modelText, setModelText] = react.useState('')
      const [catalog, setCatalog] = react.useState([])
      const [catalogError, setCatalogError] = react.useState('')
      const [catalogLoading, setCatalogLoading] = react.useState(true)
      const [effort, setEffort] = react.useState('off')
      const [maxTokens, setMaxTokens] = react.useState('256')
      const [discardThinking, setDiscardThinking] = react.useState(true)
      const [replayEffort, setReplayEffort] = react.useState('high')
      const [replayBusy, setReplayBusy] = react.useState(false)
      // 正在重放的那一行（空 = 最近一次判断）。只用来给按钮显示「重放中…」。
      const [replayRow, setReplayRow] = react.useState('')
      const [replayResult, setReplayResult] = react.useState(null)
      const [replayError, setReplayError] = react.useState('')
      // 从列表里点的那一条，结果区在它上面很远的地方：出结果后滚过去看一眼。
      const replayResultRef = react.useRef(null)
      react.useEffect(() => {
        if (replayResult === null || replayResult === undefined) return
        replayResultRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
      }, [replayResult])
      const [markBusy, setMarkBusy] = react.useState('')
      const [markError, setMarkError] = react.useState('')
      const [watchEnabled, setWatchEnabled] = react.useState(true)
      const [watchSeconds, setWatchSeconds] = react.useState('15')
      const [watchMessage, setWatchMessage] = react.useState('')
      const [extras, setExtras] = react.useState('')
      const [deny, setDeny] = react.useState('')
      // 群聊放行清单（白名单）：跟上面的黑名单成对，群里不在清单里的工具一律拒。
      const [allow, setAllow] = react.useState('')
      // Prompt 设置（默认折叠）：覆盖表 + 可选句子目录都由 /state 下发。
      const [promptCatalog, setPromptCatalog] = react.useState([])
      // 下拉里的分组顺序与标题；条目自带 group 字段，两边都缺时退回平铺。
      const [promptGroups, setPromptGroups] = react.useState([])
      const [promptOverrides, setPromptOverrides] = react.useState({})
      // 两级筛选的第一级：选了哪个分组（''=没选，默认停第一组）。
      const [promptGroup, setPromptGroup] = react.useState('')
      // 两级下拉的展开状态（宿主 Menu 是受控组件，open 由调用方给）。
      const [groupOpen, setGroupOpen] = react.useState(false)
      const [pickOpen, setPickOpen] = react.useState(false)
      const [promptPick, setPromptPick] = react.useState('')
      const [promptDraft, setPromptDraft] = react.useState('')
      const [busy, setBusy] = react.useState(false)
      const [message, setMessage] = react.useState('')
      const [failed, setFailed] = react.useState(false)
      // 这次保存有没有动到「要 /new 才生效」的项：只影响提示颜色，不参与保存。
      const [needNew, setNeedNew] = react.useState(false)
      // 大区页签：固定四格，只在会话内记用户选了哪一格（不落盘）。
      const [viewRaw, setViewRaw] = react.useState(TABS[0].value)

      /**
       * 第二层下拉的限高。
       *
       * 宿主的 Menu 浮层是 portal 到 document.body 的，祖先链断了，局部 CSS 变量传不进
       * 去；能控的只有 `--dsh-anchored-max-height`——`.scrollable` 的 max-height 就取它
       * （另一条路是 100dvh，条目多时能拉满一屏）。所以打开期间临时把它压到 264px，
       * 关闭还原。浮层本身仍由宿主渲染：阴影、圆角、滚动条、勾选、点外部关闭都不归我们。
       *
       * 必须在 `setPickOpen(true)` **之前**同步设置：Menu 的定位在 layoutEffect 里量
       * 列表高度，晚一帧它就会按未限高的全高算位置，把列表推到触发器上方。
       */
      const menuMaxRef = react.useRef(null)
      const restoreMenuMax = () => {
        if (menuMaxRef.current === null) return
        const root = document.documentElement
        if (menuMaxRef.current === '') root.style.removeProperty('--dsh-anchored-max-height')
        else root.style.setProperty('--dsh-anchored-max-height', menuMaxRef.current)
        menuMaxRef.current = null
      }
      const clampMenuMax = () => {
        if (menuMaxRef.current !== null) return
        const root = document.documentElement
        menuMaxRef.current = root.style.getPropertyValue('--dsh-anchored-max-height')
        root.style.setProperty('--dsh-anchored-max-height', '264px')
      }
      react.useEffect(() => {
        if (!pickOpen) restoreMenuMax()
      }, [pickOpen])
      // 组件卸载（切页签、收起整块）时别把变量留在 html 上：那会顺手限到别的菜单。
      react.useEffect(() => () => restoreMenuMax(), [])

      const applyState = (next) => {
        if (next === null || next === undefined) return
        setState(next)
        setMode(next.mode ?? 'keywords')
        setBotName(next.botName ?? '')
        setSelfActive(next.selfActive === true)
        setWakeWords((next.wakeWords ?? []).join('\n'))
        setSlashIds((next.slash?.allowIds ?? []).join('\n'))
        // 本地发言者记录：跟着 state 快照走（斜杠名单勾选列表的数据源）。
        setSenderNames(Array.isArray(next.senderNames) ? next.senderNames : [])
        setImageMode(next.image?.mode ?? 'placeholder')
        setDebug(next.debug === true)
        setMaxHistory(String(next.semantic?.maxHistory ?? 12))
        setStaleMinutes(String(next.semantic?.staleMinutes ?? 30))
        setMaxFiles(String(next.media?.maxFiles ?? 100))
        setRecallGap(String(next.image?.recall?.gapMinutes ?? 1))
        setRecallMax(String(next.image?.recall?.maxImages ?? 4))
        setReplayMode(next.image?.replay?.mode ?? 'off')
        setReplayGroups((next.image?.replay?.groups ?? []).join('\n'))
        setReplayKeep(String(next.image?.replay?.keep ?? 15))
        setHistMode(HISTORY_MODE_OPTIONS.some((item) => item.value === next.history?.mode)
          ? next.history.mode
          : 'body')
        setHistWindow(String(next.history?.window ?? 20))
        setHistChars(String(next.history?.maxChars ?? 2000))
        setHistPersist(next.history?.persist !== false)
        setHistMark(next.history?.markAnswered !== false)
        setMergeOn(next.merge?.enabled === true)
        // 配置里存毫秒，页面上按「秒」显示：四舍五入，最少 1 秒（填 0 消息会永远不出队）。
        setMergeSeconds(String(Math.max(1, Math.round((next.merge?.windowMs ?? 10000) / 1000))))
        setIdleOn(next.idle?.enabled === true)
        setIdleMode(IDLE_MODES.some((item) => item.value === next.idle?.mode)
          ? next.idle.mode
          : (next.idle?.mode ?? 'recall'))
        setIdleMinutes(String(next.idle?.minutes ?? 10))
        setIdleChatMinutes(String(next.idle?.chatMinutes ?? 15))
        setIdleCooldown(String(next.idle?.cooldownMinutes ?? 60))
        setIdleDaily(String(next.idle?.dailyLimit ?? 3))
        setIdleChatDaily(String(next.idle?.chatDailyLimit ?? 2))
        setIdleHourStart(String(next.idle?.hoursStart ?? 9))
        setIdleHourEnd(String(next.idle?.hoursEnd ?? 24))
        setIdleCatchUp(next.idle?.catchUpOnStart !== false)
        // 「立即回复」默认选最近活跃的那个群；已经选过且还在列表里就保持不动
        // （保存一次设置就把用户的选择重置掉很烦）。
        {
          const groups = Array.isArray(next.idleGroups) ? next.idleGroups : []
          const first = typeof groups[0]?.group === 'string' ? groups[0].group : ''
          setIdleGroupPick((prev) => (groups.some((item) => item?.group === prev) ? prev : first))
        }
        setReplyFormat(next.reply?.format ?? 'auto')
        setTimeoutMs(String(next.semantic?.timeoutMs ?? 8000))
        setModelPick(typeof next.semantic?.model === 'string' ? next.semantic.model : '')
        setModelText(typeof next.semantic?.model === 'string' ? next.semantic.model : '')
        setEffort(next.semantic?.reasoningEffort ?? 'off')
        setMaxTokens(String(next.semantic?.maxTokens ?? 256))
        setDiscardThinking(next.semantic?.discardThinking !== false)
        setWatchEnabled(next.timeout?.enabled !== false)
        setWatchSeconds(String(Math.round((next.timeout?.ms ?? 15000) / 1000)))
        setWatchMessage(typeof next.timeout?.message === 'string' ? next.timeout.message : '')
        setExtras((next.guard?.extras ?? []).join('\n'))
        setDeny((next.guard?.deny ?? []).join('\n'))
        setAllow((next.guard?.allow ?? []).join('\n'))
        // 群健康是缓存值，保存/刷新后跟着重绘。
        setHealth(next.health ?? null)
        // 本地群名记录：跟着 state 快照走（勾选列表的数据源）。
        setGroupNames(Array.isArray(next.groupNames) ? next.groupNames : [])
        setPromptCatalog(Array.isArray(next.promptCatalog) ? next.promptCatalog : [])
        setPromptGroups(Array.isArray(next.promptGroups) ? next.promptGroups : [])
        setPromptOverrides(next.promptOverrides !== null && typeof next.promptOverrides === 'object'
          ? next.promptOverrides
          : {})
      }

      /**
       * 换回复模式：直接切，不再拦一道。
       *
       * 以前语义参数会随模式消失（那一格页签是条件渲染的），所以切走前要把没保存的
       * 语义参数问一句「要不要丢」。现在语义判断是常驻页签、参数一直在页面上，
       * 切模式只影响它生不生效，不影响值还在不在——确认条和「丢弃」这套一并删掉。
       */
      const requestMode = (next) => {
        if (next === mode) return
        setMode(next)
      }

      /** 切页签。 */
      const changeView = (next) => {
        setViewRaw(next)
      }

      react.useEffect(() => {
        let alive = true
        fetch(STATE_PATH, { credentials: 'same-origin', cache: 'no-store' })
          .then(async (response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            return response.json()
          })
          .then((data) => {
            if (!alive) return
            if (data?.ok !== true) throw new Error(data?.error?.message ?? '返回体不带 ok')
            applyState(data.state)
          })
          .catch((error) => {
            if (!alive) return
            setFailed(true)
            setMessage(`读不到当前配置：${error instanceof Error ? error.message : String(error)}`)
          })
        return () => { alive = false }
      }, [])

      // 「自动获取」机器人名字：走 bot_profile 同一条凭据链路，服务端会先校验开关
      // 已保存开启。拿到名字只填进输入框，不自动保存——和手填一样，等用户点保存。
      const fetchBotName = async () => {
        setBotNameFetchBusy(true)
        setBotNameNote(null)
        try {
          const response = await fetch(BOT_NAME_PATH, { credentials: 'same-origin', cache: 'no-store' })
          const data = await response.json().catch(() => null)
          if (data?.ok === true && typeof data?.name === 'string' && data.name.trim() !== '') {
            const fetched = data.name.trim().slice(0, 64)
            setBotName(fetched)
            setBotNameNote({ kind: 'ok', text: `已获取「${fetched}」并填入，点下方「保存设置」后生效。` })
          } else {
            setBotNameNote({
              kind: 'error',
              text: data?.error?.message ?? `获取失败：HTTP ${response.status}`,
            })
          }
        } catch (error) {
          setBotNameNote({
            kind: 'error',
            text: `获取失败：${error instanceof Error ? error.message : String(error)}`,
          })
        } finally {
          setBotNameFetchBusy(false)
        }
      }

      // 群健康刷新：读各群 bot_state / info，只读、不改任何东西。
      // 节流在服务端（一分钟一次），这里只负责把 429 的原因说清楚。
      const refreshHealth = async () => {
        setHealthBusy(true)
        setHealthNote(null)
        try {
          const response = await fetch(HEALTH_PATH, { credentials: 'same-origin', cache: 'no-store' })
          const data = await response.json().catch(() => null)
          if (data?.health !== undefined && data.health !== null) setHealth(data.health)
          // 刷新顺手把服务端合并后的群名记录带回来（勾选列表跟着换新）。
          if (Array.isArray(data?.groupNames)) setGroupNames(data.groupNames)
          if (response.ok && data?.ok === true) {
            setHealthNote({ kind: 'ok', text: '已刷新' })
          } else if (response.status === 429) {
            const secs = Math.max(1, Math.ceil((data?.retryAfterMs ?? 60000) / 1000))
            setHealthNote({
              kind: 'warn',
              text: `${data?.error?.message ?? '刷新太快'}（${secs} 秒后可以再刷）`,
            })
          } else {
            setHealthNote({ kind: 'error', text: data?.error?.message ?? `刷新失败（HTTP ${response.status}）` })
          }
        } catch (error) {
          setHealthNote({ kind: 'error', text: `刷新失败：${error instanceof Error ? error.message : String(error)}` })
        } finally {
          setHealthBusy(false)
        }
      }

      // 「生效群聊」勾选列表的刷新：与「群健康」同一个接口（同一个节流、同一个合并），
      // 但只更新群名记录，不动表单——和 refreshIdle 同一个理由（不冲掉没保存的改动）。
      const refreshReplayNames = async () => {
        if (replayNamesBusy) return
        setReplayNamesBusy(true)
        setReplayNamesNote(null)
        try {
          const response = await fetch(HEALTH_PATH, { credentials: 'same-origin', cache: 'no-store' })
          const data = await response.json().catch(() => null)
          if (data?.health !== undefined && data.health !== null) setHealth(data.health)
          if (Array.isArray(data?.groupNames)) setGroupNames(data.groupNames)
          if (response.ok && data?.ok === true) {
            setReplayNamesNote({ kind: 'ok', text: '已把最近聊过的群并入记录' })
          } else if (response.status === 429) {
            const secs = Math.max(1, Math.ceil((data?.retryAfterMs ?? 60000) / 1000))
            setReplayNamesNote({
              kind: 'warn',
              text: `${data?.error?.message ?? '刷新太快'}（${secs} 秒后可以再刷）`,
            })
          } else {
            setReplayNamesNote({ kind: 'error', text: data?.error?.message ?? `刷新失败（HTTP ${response.status}）` })
          }
        } catch (error) {
          setReplayNamesNote({ kind: 'error', text: `刷新失败：${error instanceof Error ? error.message : String(error)}` })
        } finally {
          setReplayNamesBusy(false)
        }
      }

      // 勾选即生效：只把 image.replay.groups 发给后端单字段保存（REPLAY_GROUPS_PATH），
      // 不走底部保存条——那会整份提交表单，把没保存的其它改动一起存进去。
      // 本地表单状态同步更新：保存条里的「保存」用同一份数据，两边永远对得上。
      const toggleReplayGroup = async (id) => {
        if (replaySaveBusy) return
        const current = toList(replayGroups)
        const wanted = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
        setReplayGroups(wanted.join('\n'))
        setReplaySaveBusy(true)
        setReplaySaveNote(null)
        try {
          const response = await fetch(REPLAY_GROUPS_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ groups: wanted }),
          })
          const data = await response.json().catch(() => null)
          if (response.ok && data?.ok === true) {
            // 回填后端归一化后的清单：被 cleanIds 丢掉的脏行当场消失，两边对得上。
            setReplayGroups((Array.isArray(data.groups) ? data.groups : wanted).join('\n'))
            setReplaySaveNote({ kind: 'ok', text: '已生效' })
          } else {
            setReplaySaveNote({ kind: 'error', text: data?.error?.message ?? `保存失败（HTTP ${response.status}）` })
          }
        } catch (error) {
          setReplaySaveNote({ kind: 'error', text: `保存失败：${error instanceof Error ? error.message : String(error)}` })
        } finally {
          setReplaySaveBusy(false)
        }
      }

      // 「允许使用 /」名单的刷新：后端读本地历史找最近发言的 10 个人，整份替换记录。
      // 已勾选的人存在配置里，替换不影响他们（不在新记录里的勾选项照常显示）。
      const refreshSenders = async () => {
        if (senderBusy) return
        setSenderBusy(true)
        setSenderNote(null)
        try {
          const response = await fetch(SENDER_REFRESH_PATH, {
            method: 'POST',
            credentials: 'same-origin',
          })
          const data = await response.json().catch(() => null)
          if (response.ok && data?.ok === true) {
            setSenderNames(Array.isArray(data.senders) ? data.senders : [])
            setSenderNote({ kind: 'ok', text: '已用最近发言的 10 个人替换记录' })
          } else {
            setSenderNote({ kind: 'error', text: data?.error?.message ?? `刷新失败（HTTP ${response.status}）` })
          }
        } catch (error) {
          setSenderNote({ kind: 'error', text: `刷新失败：${error instanceof Error ? error.message : String(error)}` })
        } finally {
          setSenderBusy(false)
        }
      }

      // 勾选即生效：只把 slash.allowIds 发给后端单字段保存，不走底部保存条（同一理由）。
      const toggleSlashSender = async (id) => {
        if (slashSaveBusy) return
        const current = toList(slashIds)
        const wanted = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
        setSlashIds(wanted.join('\n'))
        setSlashSaveBusy(true)
        setSlashSaveNote(null)
        try {
          const response = await fetch(SLASH_IDS_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ids: wanted }),
          })
          const data = await response.json().catch(() => null)
          if (response.ok && data?.ok === true) {
            setSlashIds((Array.isArray(data.ids) ? data.ids : wanted).join('\n'))
            setSlashSaveNote({ kind: 'ok', text: '已生效' })
          } else {
            setSlashSaveNote({ kind: 'error', text: data?.error?.message ?? `保存失败（HTTP ${response.status}）` })
          }
        } catch (error) {
          setSlashSaveNote({ kind: 'error', text: `保存失败：${error instanceof Error ? error.message : String(error)}` })
        } finally {
          setSlashSaveBusy(false)
        }
      }

      // 「最近的主动发言」手动刷新：重拉 state 但**只替换冷场那一列**。
      // 故意不走 applyState——那会把没保存的表单改动全部冲掉（打开页面查一次、
      // 之后手动刷新，是这条列表的既定节奏，不加自动轮询）。
      const refreshIdle = async () => {
        setIdleRefreshBusy(true)
        try {
          const response = await fetch(STATE_PATH, { credentials: 'same-origin', cache: 'no-store' })
          const data = await response.json().catch(() => null)
          if (data?.ok === true && Array.isArray(data.state?.idleRecent)) {
            const next = data.state.idleRecent
            setState((prev) => (prev === null ? prev : { ...prev, idleRecent: next }))
          }
        } catch {
          // 刷新失败保持原样：辅助信息，不值得为它弹错
        } finally {
          setIdleRefreshBusy(false)
        }
      }

      // 「立即回复」：不等阈值/冷却，现在就让它在选中的群里接一句。
      // 只合并冷场那两块（列表 + 群候选），不碰表单——和 refreshIdle 同一个理由。
      const fireIdleNow = async () => {
        if (idleFireBusy) return
        setIdleFireBusy(true)
        setIdleFireNote(null)
        try {
          const response = await fetch(IDLE_FIRE_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ group: idleGroupPick }),
          })
          const data = await response.json().catch(() => null)
          if (data?.ok !== true) {
            setIdleFireNote({
              kind: 'error',
              text: data?.error?.message ?? `触发失败：HTTP ${response.status}`,
            })
            return
          }
          if (data.state !== null && data.state !== undefined) {
            const patch = {
              idleRecent: Array.isArray(data.state.idleRecent) ? data.state.idleRecent : [],
              idleGroups: Array.isArray(data.state.idleGroups) ? data.state.idleGroups : [],
            }
            setState((prev) => (prev === null ? prev : { ...prev, ...patch }))
          }
          setIdleFireNote({ kind: data.fired === true ? 'ok' : 'error', text: data.message ?? '' })
        } catch (error) {
          setIdleFireNote({
            kind: 'error',
            text: `触发失败：${error instanceof Error ? error.message : String(error)}`,
          })
        } finally {
          setIdleFireBusy(false)
        }
      }
      // 判断模型的下拉候选：直接读 Harness 已配置的 provider/model。
      // 读不到（账号没登录、适配器不提供目录、超时）就让页面退回手动填写，
      // 不阻塞设置页其余部分——列表为空时照样能保存手填的值。
      react.useEffect(() => {
        let alive = true
        fetch(MODELS_PATH, { credentials: 'same-origin', cache: 'no-store' })
          .then(async (response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            return response.json()
          })
          .then((data) => {
            if (!alive) return
            const list = Array.isArray(data?.models) ? data.models : []
            setCatalog(list.filter((item) => typeof item?.value === 'string' && item.value !== ''))
            setCatalogError(
              typeof data?.error === 'string' && data.error !== ''
                ? data.error
                : Array.isArray(data?.failures) && data.failures.length > 0
                  ? data.failures.map((item) => `${item.provider}: ${item.message}`).join('；')
                  : ''
            )
          })
          .catch((error) => {
            if (!alive) return
            setCatalog([])
            setCatalogError(error instanceof Error ? error.message : String(error))
          })
          .finally(() => {
            if (alive) setCatalogLoading(false)
          })
        return () => { alive = false }
      }, [])

      // 输入框留空或填了非数字时退回 15 秒，不要悄悄变成下限 3 秒
      const watchMs = () => {
        const seconds = Number(watchSeconds)
        return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 15000
      }

      // 输入框留空时退回默认 100；下限是 1（没有「0 = 不限」这种写法）。
      const maxFilesValue = () => {
        const text = String(maxFiles).trim()
        if (text === '') return 100
        const number = Number(text)
        return Number.isFinite(number) ? number : 100
      }

      // 留空时退回默认值：窗口清空一下就变成 0（= 关掉注入）太容易误伤
      const numberOf = (value, fallback) => {
        const text = String(value).trim()
        if (text === '') return fallback
        const number = Number(text)
        return Number.isFinite(number) ? number : fallback
      }

      // 判断模型：目录里有就用下拉，否则退回手填。
      // 保存值不在目录里（模型下线、目录读不到）时也走手填，别让下拉悄悄显示成第一项。
      const catalogValues = catalog.map((item) => item.value)
      // 保存着一个目录里没有的模型（写错、模型下线）：不拦着保存，但要说一句——
      // 判断调用会 NO_ADAPTER，表现是「群里怎么都不回」。
      const modelUnlisted = !catalogLoading
        && catalog.length > 0
        && modelPick !== ''
        && modelPick !== MODEL_MANUAL
        && !catalogValues.includes(modelPick)
      const showManual = !catalogLoading && (
        catalog.length === 0
        || modelPick === MODEL_MANUAL
        || modelUnlisted
      )
      // 存进配置的那串 `provider/model`；空串 = 跟随默认模型。
      const modelRef = () => {
        if (modelPick === MODEL_MANUAL) return modelText.trim()
        if (modelPick === '') return catalog.length === 0 ? modelText.trim() : ''
        return modelPick
      }

      // 数值字段的合法区间，覆盖设置页上的每个数字输入框（浏览器 bundle 引不到
      // config.js 的 LIMITS，只能在前端留一份）。保存前先查一遍：越界就停下并提示，
      // 不发请求，也不让后端静默钳制。
      // 注意不是「和 LIMITS 一一对应」：LIMITS 里还有 `semanticMaxChars` 这种没有输入框、
      // 只能手改 settings.json / 调 API 的字段，它们由后端 findOutOfRange 兜住
      // （见 config.js: NUMERIC_FIELDS）。
      // 每项最后那个值是「这个输入框在哪个页签」：保存条是吸底的，可以在别的页签点保存，
      // 报错时必须先切回它所在的页签，否则用户只看到一句找不到地方的提示。
      // 页签名跟 TABS 的 value 一一对应（rhythm / contents / semantic / runtime），
      // 改动 TABS 或搬动任何一个字段时，这里必须一起改。
      const firstOutOfRange = () => {
        const fields = [
          ['qs-recall-gap', '分批间隔（分钟）', recallGap, 1, 60, 'contents'],
          ['qs-recall-max', '单轮最多给几张', recallMax, 1, 20, 'contents'],
          ['qs-merge-seconds', '合并消息间隔时间', mergeSeconds, 1, 600, 'rhythm'],
          ['qs-max-history', '参考最近消息条数', maxHistory, 0, 30, 'semantic'],
          ['qs-stale-minutes', '新话题间隔（分钟）', staleMinutes, 1, 1440, 'semantic'],
          ['qs-timeout', '单次判断超时', timeoutMs, 1000, 1800000, 'semantic'],
          ['qs-max-tokens', '单次输出上限', maxTokens, 16, 8192, 'semantic'],
          ['qs-media-max', '最多保留文件数', maxFiles, 1, 5000, 'contents'],
          ['qs-hist-window', '最多带多少条', histWindow, 0, 50, 'contents'],
          ['qs-hist-chars', '最多带多少字', histChars, 200, 8000, 'contents'],
          ['qs-watch-seconds', '超时阈值', watchSeconds, 3, 120, 'rhythm'],
          ['qs-idle-minutes', '等回复时长（分钟）', idleMinutes, 1, 30, 'rhythm'],
          ['qs-idle-chat-minutes', '链式找话题等待（分钟）', idleChatMinutes, 1, 120, 'rhythm'],
          ['qs-idle-cooldown', '两次发言最小间隔（分钟）', idleCooldown, 1, 240, 'rhythm'],
          ['qs-idle-daily', '每天最多接几次', idleDaily, 1, 20, 'rhythm'],
          ['qs-idle-chat-daily', '每天找话题上限', idleChatDaily, 1, 20, 'rhythm'],
          ['qs-idle-from', '活跃时段起始（点）', idleHourStart, 0, 23, 'rhythm'],
          ['qs-idle-to', '活跃时段结束（点）', idleHourEnd, 0, 24, 'rhythm'],
        ]
        for (const [id, label, value, min, max, pane] of fields) {
          const text = String(value ?? '').trim()
          if (text === '') continue
          const number = Number(text)
          if (!Number.isFinite(number)) continue
          if (number < min || number > max) return { id, label, min, max, pane }
        }
        return null
      }

      const save = async () => {
        const bad = firstOutOfRange()
        if (bad !== null) {
          setNeedNew(false)
          setFailed(true)
          setMessage(`「${bad.label}」超出范围 ${bad.min}–${bad.max}，请重新输入。`)
          // 那个输入框可能在另一个页签里：先切过去，等这一帧渲染出来再滚+聚焦。
          if (bad.pane !== view) setViewRaw(bad.pane)
          const reveal = () => {
            if (typeof document === 'undefined') return
            const field = document.getElementById(bad.id)
            if (field === null || field === undefined) return
            field.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
            field.focus?.()
          }
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(reveal)
          else reveal()
          return
        }
        setBusy(true)
        setMessage('')
        setFailed(false)
        setNeedNew(false)
        try {
          const response = await fetch(CONFIG_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              mode,
              botName: botName.trim(),
              wakeWords: toList(wakeWords),
              slash: {
                allowIds: toList(slashIds),
              },
              image: {
                mode: imageMode,
                recall: {
                  gapMinutes: numberOf(recallGap, 1),
                  maxImages: numberOf(recallMax, 4),
                },
                replay: {
                  mode: replayMode,
                  groups: toList(replayGroups),
                  keep: numberOf(replayKeep, 15),
                },
              },
              reply: {
                format: replyFormat,
              },
              debug,
              semantic: {
                model: modelRef(),
                maxHistory: Number(maxHistory),
                staleMinutes: numberOf(staleMinutes, 30),
                timeoutMs: Number(timeoutMs),
                reasoningEffort: effort,
                maxTokens: Number(maxTokens),
                discardThinking,
              },
              timeout: {
                enabled: watchEnabled,
                ms: watchMs(),
                message: watchMessage.trim(),
              },
              merge: {
                enabled: mergeOn,
                // 页面按秒填，存的是毫秒：留空退回 10 秒（0 毫秒会让消息永远不出队）。
                windowMs: Math.round(numberOf(mergeSeconds, 10) * 1000),
              },
              idle: {
                enabled: idleOn,
                mode: IDLE_MODES.some((item) => item.value === idleMode) ? idleMode : 'recall',
                // 留空按默认值算；越界在 firstOutOfRange 就拦下了，这里只做兜底。
                minutes: numberOf(idleMinutes, 10),
                chatMinutes: numberOf(idleChatMinutes, 15),
                cooldownMinutes: numberOf(idleCooldown, 60),
                dailyLimit: numberOf(idleDaily, 3),
                chatDailyLimit: numberOf(idleChatDaily, 2),
                hoursStart: numberOf(idleHourStart, 9),
                hoursEnd: numberOf(idleHourEnd, 24),
                catchUpOnStart: idleCatchUp,
              },
              guard: {
                extras: toList(extras),
                deny: toList(deny),
                allow: toList(allow),
              },
              promptOverrides,
              media: {
                maxFiles: maxFilesValue(),
              },
              history: {
                mode: HISTORY_MODE_OPTIONS.some((item) => item.value === histMode) ? histMode : 'body',
                window: numberOf(histWindow, 20),
                maxChars: numberOf(histChars, 2000),
                persist: histPersist,
                markAnswered: histMark,
              },
              // 工作区不再随保存提交：im-qqbot.cwd 归官方 0.5.6 设置页管，
              // 套件只读展示（见「机器人工作区」那一行）。
            }),
          })
          const data = await response.json().catch(() => null)
          if (response.ok && data?.ok === true) {
            applyState(data.state)
            setFailed(false)
            setNeedNew(Array.isArray(data.needsNewSession) && data.needsNewSession.length > 0)
            setMessage(data.note ?? '已保存')
          } else {
            setFailed(true)
            setMessage(data?.error?.message ?? `保存失败（HTTP ${response.status}）`)
          }
        } catch (error) {
          setFailed(true)
          setMessage(`保存失败：${error instanceof Error ? error.message : String(error)}`)
        } finally {
          setBusy(false)
        }
      }

      // 语义调试：把一条真实判断原样重发，保留 thinking。
      // `id` 为空 = 最近一次判断；带 id = 聊天记录列表里点的那一行。
      // 不保存配置，所以不需要先点「保存」；也不写日志、不影响真实判定。
      const replay = async (id) => {
        const rowId = typeof id === 'string' ? id : ''
        setReplayBusy(true)
        setReplayRow(rowId)
        setReplayError('')
        try {
          const response = await fetch(REPLAY_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(rowId === ''
              ? { index: 0, effort: replayEffort }
              : { id: rowId, effort: replayEffort }),
          })
          const data = await response.json().catch(() => null)
          if (response.ok && data?.ok === true) {
            const out = data.replay ?? null
            setReplayResult(out)
            // 后端要是旧版本，会忽略 id、去重放「最近一次」——结果里的 requested.id 就对不上。
            // 不静默：否则人会以为自己在看这一条的思考。
            setReplayError(
              rowId !== '' && out?.requested?.id !== rowId
                ? '注意：DSH目前运行的还是旧版本插件，这次重放的是「最近一次判断」而不是你点的那条。重启DSH后再试。'
                : ''
            )
          } else {
            setReplayResult(null)
            const reason = data?.error?.message ?? `重放失败（HTTP ${response.status}）`
            setReplayError(
              rowId !== '' && /还没有可重放/.test(reason)
                ? 'DSH目前运行的还是旧版插件，无法重放。请重启DSH后再试。'
                : reason
            )
          }
        } catch (error) {
          setReplayResult(null)
          setReplayError(`重放失败：${error instanceof Error ? error.message : String(error)}`)
        } finally {
          setReplayBusy(false)
          setReplayRow('')
        }
      }

      // 标注一条：`label` = should-reply（该回）或 should-not-reply（不回），都是同一份样本库。
      // `marked: false` 取消标注；同一条换标签是「改标」，后端会就地替换。
      const markMiss = async (id, marked, label) => {
        setMarkBusy(id)
        setMarkError('')
        try {
          const response = await fetch(MARK_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id, marked, label }),
          })
          const data = await response.json().catch(() => null)
          if (response.ok && data?.ok === true) {
            setState((prev) => {
              if (prev === null) return prev
              const on = data.marked === true
              const nextLabel = on ? (data.markedLabel ?? label ?? '') : ''
              const patch = (item) => (item.id === id ? { ...item, marked: on, markedLabel: nextLabel } : item)
              return {
                ...prev,
                semanticRecent: (prev.semanticRecent ?? []).map(patch),
                semanticMisses: {
                  ...(prev.semanticMisses ?? {}),
                  count: data.count,
                  total: data.total,
                  shouldReply: data.shouldReply,
                  shouldNotReply: data.shouldNotReply,
                  rows: (prev.semanticMisses?.rows ?? []).map(patch),
                },
              }
            })
          } else {
            setMarkError(data?.error?.message ?? `标记失败（HTTP ${response.status}）`)
          }
        } catch (error) {
          setMarkError(`标记失败：${error instanceof Error ? error.message : String(error)}`)
        } finally {
          setMarkBusy('')
        }
      }

      if (state === null) {
        return h('div', { className: 'qs-root' },
          h('style', null, CSS),
          h('div', { className: 'qs-empty' }, '正在读取 QQ 机器人套件设置…')
        )
      }

      const semanticSelected = mode === 'semantic'
      // 页签固定四个，但仍然要兜一层：viewRaw 可能是旧版本存下的值（rules / 已删掉的
      // 页签名），直接交给 SegmentedTabs 会算不出下标（findIndex 返回 -1），
      // 滑块滑出轨道、所有页签都变成未选中。认不出来的就落回第一页。
      const view = TABS.some((item) => item.value === viewRaw) ? viewRaw : TABS[0].value
      const ready = state.semanticReady === true
      // 后端是不是「认 id、能重放某一行的那版」；不是就禁用按钮，别让人点了白等一次模型调用。
      const replayById = state.replayById === true
      const guard = state.guard ?? {}
      // deny 的「到底挂上了没有」：guard.js 在建会话时回写，名字写错只有这里看得见。
      const denyResult = guard.denyResult ?? null
      const denyApplied = Array.isArray(denyResult?.applied) ? denyResult.applied : []
      const denyFailed = Array.isArray(denyResult?.failed) ? denyResult.failed : []
      // 群健康：后端缓存 + 官方字段的中文说法。
      const healthGroups = Array.isArray(health?.groups) ? health.groups : []
      const recvLabel = (value) => (value === 'all'
        ? '全部消息'
        : value === 'only_mention'
          ? '仅 @'
          : value === 'mention_and_context'
            ? '@ 及上下文'
            : (value === '' ? '未知' : value))
      const healthWarn = (code) => (code === 'recv_not_all'
        ? '机器人只接收被@时的消息，语义识别功能无法生效'
        : code === 'proactive_off'
          ? '未开启“允许主动发送消息“权限，冷场回复功能无法生效'
          : code)
      // 图片重放管理「生效群聊」的勾选列表：本地群名记录为主；配置里已有但记录里没有的
      // （手填过的旧 ID）也列出来，免得「看不见但还在生效」。记录按 id 去重（合并逻辑
      // 不该出重复，保险起见）；未勾选的记录行只是展示，勾上才写进配置。
      const replayGroupsList = toList(replayGroups)
      const replayItems = (() => {
        const seen = new Set()
        const rows = []
        for (const row of groupNames) {
          const id = typeof row?.id === 'string' ? row.id : ''
          if (id === '' || seen.has(id)) continue
          seen.add(id)
          rows.push({ id, label: typeof row.name === 'string' && row.name !== '' ? row.name : id, checked: replayGroupsList.includes(id) })
        }
        for (const id of replayGroupsList) {
          if (!seen.has(id)) rows.push({ id, label: `（记录里没有）${id}`, checked: true })
        }
        return rows
      })()
      // 「允许使用 /」的勾选列表：最近发言者记录为主；配置里已有但不在记录里的
      // （刷新被替换掉 / 手填过的）也列出来——已勾选的人永远不能因为刷新而消失。
      const slashIdsList = toList(slashIds)
      const senderItems = (() => {
        const seen = new Set()
        const rows = []
        for (const row of senderNames) {
          const id = typeof row?.id === 'string' ? row.id : ''
          if (id === '' || seen.has(id)) continue
          seen.add(id)
          rows.push({ id, label: typeof row.name === 'string' && row.name !== '' ? row.name : id, checked: slashIdsList.includes(id) })
        }
        for (const id of slashIdsList) {
          if (!seen.has(id)) rows.push({ id, label: `（记录里没有）${id}`, checked: true })
        }
        return rows
      })()
      const recentJudges = Array.isArray(state.semanticRecent) ? state.semanticRecent : []
      // 冷场触发单独一列：它不经过语义判定，不能和上面那份 YES/NO 列表混在一起。
      const idleRecent = Array.isArray(state.idleRecent) ? state.idleRecent : []
      // 冷场「立即回复」的群候选（gate 从群历史环里取，按最后一条消息时间倒序）。
      const idleGroups = Array.isArray(state.idleGroups) ? state.idleGroups : []
      const idlePicked = idleGroups.find((item) => item?.group === idleGroupPick) ?? idleGroups[0] ?? null
      const lastJudge = recentJudges[0]
      // 只有「没放行」的判断才可能是漏判：yes 的那次已经回复过了。
      // 列表来自聊天记录文件（不是内存），重启、翻得更早都还在。
      const missRows = Array.isArray(state.semanticMisses?.rows) ? state.semanticMisses.rows : []
      const missPersist = state.semanticMisses?.persist !== false
      const missRowCount = state.semanticMisses?.count ?? 0
      // 正负样本分开数：只看总数看不出「两类都攒到没有」。
      const missReplyCount = state.semanticMisses?.shouldReply ?? missRowCount
      const missSilentCount = state.semanticMisses?.shouldNotReply ?? 0
      const missPath = state.semanticMisses?.path ?? ''
      const missHistoryPath = state.semanticMisses?.historyPath ?? ''
      const missLogPath = state.semanticMisses?.logPath ?? ''
      const missFromLog = missRows.some((item) => item.source === 'log')
      const modeDesc = MODES.find((item) => item.value === mode)?.desc ?? ''

      const messageClass = message === ''
        ? 'qs-msg'
        : `qs-msg ${failed ? 'qs-msg-error' : needNew ? 'qs-msg-warn' : 'qs-msg-ok'}`

      const savebar = h('div', { className: 'qs-foot' },
        h('div', { className: 'qs-row', style: { borderBottom: 'none', paddingBottom: 0 } },
          h('div', { className: 'qs-rowtext' },
            h('span', { className: messageClass }, message !== ''
              ? message
              : '保存后立即生效；带 * 的项要发 /new 重开会话才生效。')
          ),
          h('div', { className: 'qs-ctrl' },
            h(ActionButton, { variant: 'primary', disabled: busy, onClick: save },
              busy ? '保存中…' : '保存设置')
          )
        )
      )

      /**
       * Prompt 设置：原生 details 默认折叠，收起时只占一行，设置页不会被拉长。
       * 展开后默认也只有一个下拉 + 一个输入框；已经覆盖的句子才逐条列出。
       */
      const covered = promptCatalog.filter((item) =>
        typeof promptOverrides[item.id] === 'string' && promptOverrides[item.id] !== '')
      const catalogById = (id) => promptCatalog.find((item) => item.id === id)
      /** 当前真正生效的文案：有覆盖用覆盖值，没有就用内置原文。 */
      const promptCurrentOf = (id) => {
        const item = catalogById(id)
        if (!item) return ''
        const override = promptOverrides[id]
        return typeof override === 'string' && override !== '' ? override : item.source
      }
      /** 恢复默认：去掉覆盖，并把输入框还原成内置原文。 */
      const promptResetOne = (id) => {
        const next = { ...promptOverrides }
        delete next[id]
        setPromptOverrides(next)
        if (promptPick === id) setPromptDraft(catalogById(id)?.source ?? '')
      }
      const promptPicked = catalogById(promptPick)
      /**
       * 两级：第一层选功能模块（分组），第二层选该模块里的条目。两个都是下拉。
       *
       * 为什么不再平铺：37 条全量列表约 2000px，页面被拉得很长（用户：
       * 「这个界面布局太长了」）。
       * 为什么第二层也是下拉：条目最多的一组 19 条，常显列表再短也占一屏；做成下拉后
       * 整块只剩两行，打开时限高 264px 滚动（用户原话：「我就是要做成另一个下拉列表。
       * 只不过高度固定用滚动条」）。层级只有这两层，不再往下拆组。
       * 名字前面带 `*` 的是已经改过的条目；模块名前面带 `*` 说明这组里有改动。
       */
      /**
       * 条目的组内短名。label 形如 `模块 - 情形：作用`，依次剥掉两级前缀，
       * 只留用户真正在找的那半句：
       *   1. `模块` —— 第一层已经选过了，不必重复（`防冷场 - ...` → `主动发言：...`）；
       *   2. `情形` —— 组名里已经有了（`防冷场 · 主动发言` 的尾巴），剥掉后剩 `语气定位，...`。
       * 语义判断这类组名只有一个词（不含 ` · `），第 2 步跳过，`判 YES：...` 原样保留——
       * 那半句本身有信息量，剥掉就看不出在判什么了。
       */
      const promptShortOf = (item, groupLabel) => {
        let label = typeof item.label === 'string' ? item.label : ''
        const dash = label.indexOf(' - ')
        if (dash >= 0) label = label.slice(dash + 3)
        const parts = String(groupLabel ?? '').split(' · ')
        const situation = parts.length > 1 ? parts[parts.length - 1] : ''
        if (situation !== '' && label.startsWith(`${situation}：`)) {
          label = label.slice(situation.length + 1)
        }
        return label
      }
      const promptHasOverride = (item) =>
        typeof promptOverrides[item.id] === 'string' && promptOverrides[item.id] !== ''
      const promptGroupLabelOf = (id) => promptGroups.find((group) => group.id === id)?.label ?? ''
      /** 没选过分组时默认停在第一组：二级下拉立刻有东西可选，不必先点一次。 */
      const groupView = promptGroup !== '' ? promptGroup : (promptGroups[0]?.id ?? '')
      const promptRows = groupView === ''
        ? []
        : promptCatalog
          .filter((item) => item.group === groupView)
          .map((item) => ({ item, text: promptShortOf(item, promptGroupLabelOf(groupView)) }))
      /**
       * 第一层下拉的选项。用宿主的 Menu 原语渲染（`@deepseek-ai/dsh-client-ui-primitives`
       * 的 `Menu`，和「设置 → 语言」那个下拉同一个组件），样式随主题走，不自己画浮层。
       * 触发器的长相照抄 locale 插件 `LanguageRow` 的 `.selector`（36px 胶囊 + chevron），
       * 尺寸与颜色都来自宿主 token，见 CSS 里的 `.qs-selector`。
       */
      const promptGroupItems = promptGroups.flatMap((group) => {
        const items = promptCatalog.filter((item) => item.group === group.id)
        if (items.length === 0) return []
        const changed = items.filter(promptHasOverride).length
        return [{
          id: group.id,
          label: `${changed > 0 ? '* ' : ''}${group.label}（${items.length}）`,
        }]
      })
      const promptGroupText = promptGroupItems.find((item) => item.id === groupView)?.label
        ?? '选择功能模块'
      /** 切组：选中的那条不在新组里就清空编辑区，免得「下拉没勾、下面却有内容」。 */
      const pickGroup = (id) => {
        setPromptGroup(id)
        setGroupOpen(false)
        setPickOpen(false)
        const ids = promptCatalog.filter((item) => item.group === id).map((item) => item.id)
        if (!ids.includes(promptPick)) {
          setPromptPick('')
          setPromptDraft('')
        }
      }
      const promptGroupAnchor = h('button', {
        type: 'button',
        className: 'qs-selector',
        'aria-haspopup': 'menu',
        'aria-expanded': groupOpen,
        onClick: () => {
          setPickOpen(false)
          setGroupOpen((value) => !value)
        },
      },
        h('span', { className: 'qs-selector-text' }, promptGroupText),
        Chevron())

      /**
       * 第二层下拉的选项：组内所有提示词，改过的名字前带 `*`。
       * 用的是同一个宿主 Menu 原语（浮层、勾选、Esc / 点外部关闭都是它的），
       * 只把 max-height 压到 264px 让它滚动，见上面那个 effect。
       */
      const promptItemChoices = promptRows.map((row) => ({
        id: row.item.id,
        label: `${promptHasOverride(row.item) ? '* ' : ''}${row.text}`,
      }))
      const promptPickText = promptItemChoices.find((choice) => choice.id === promptPick)?.label
        ?? (promptPick === '' ? '选择提示词' : (promptPicked?.label ?? '选择提示词'))
      const pickPrompt = (id) => {
        setPromptPick(id)
        setPickOpen(false)
        setPromptDraft(promptCurrentOf(id))
      }
      const promptPickAnchor = h('button', {
        type: 'button',
        className: 'qs-selector',
        'aria-haspopup': 'menu',
        'aria-expanded': pickOpen,
        onClick: () => {
          setGroupOpen(false)
          if (pickOpen) {
            setPickOpen(false)
            return
          }
          // 限高要在打开之前生效，否则 Menu 首次量高度拿到的是全高（见上面的注释）。
          clampMenuMax()
          setPickOpen(true)
        },
      },
        h('span', { className: 'qs-selector-text' }, promptPickText),
        Chevron())

      const promptSection = h(Collapse, {
        title: '提示词改写',
        note: `已覆盖 ${covered.length} / ${promptCatalog.length} 项 · 点开配置`,
      },
        h('div', { className: 'qs-prompt-body' },
          h('p', { className: 'qs-desc', style: { display: 'block', margin: '12px 0 10px' } },
            '两个下拉：先选功能模块，再选该模块里的提示词（条目多时下拉里滚动看）；名字前面带 `*` 的是已经改过的（模块名带 `*` 说明这组里有改动）。选中后下面是当前生效的文案，改完「暂存这一条」→ 底部「保存设置」。标「谨慎」的句子在挡具体事故，改前先看清它原本在挡什么。'),
          h('details', { className: 'qs-guide-fold' },
            h('summary', null, '群聊提示词、人设不在这里改 —— 去哪改？'),
            h('div', { className: 'qs-guide' },
              h('div', { className: 'qs-guide-row' },
                h('span', { className: 'qs-guide-key' }, '群聊 / 私聊提示词'),
                h('span', { className: 'qs-guide-val' },
                  '「群聊额外 system prompt」和「私聊额外 system prompt」需前往官方插件设置：设置 → QQ 机器人绑定 → 个性化提示词。以下这些条目是套件自己的判断与上下文提示词。')),
              h('div', { className: 'qs-guide-row' },
                h('span', { className: 'qs-guide-key' }, '助手性格（人设）'),
                h('span', { className: 'qs-guide-val' },
                  'Agent人设需要使用 dsh 的「创造模式」创建 Agent 预设，并在官方插件设置页面中填入。本插件无法修改人设。')))),
          h('div', { className: 'qs-prompt-filters' },
            h('span', { className: 'qs-prompt-filter-name' }, '功能模块'),
            hasPrimitive('Menu')
              ? h(ui.Menu, {
                open: groupOpen,
                anchor: promptGroupAnchor,
                items: promptGroupItems,
                selectedId: groupView,
                onSelect: pickGroup,
                onClose: () => setGroupOpen(false),
                align: 'start',
                portal: true,
              })
              // 兜底：老版本宿主没有 Menu 原语时退回原生下拉，至少还能用。
              : h('select', {
                className: 'qs-input',
                value: groupView,
                'aria-label': '选择提示词所属的功能模块',
                onChange: (event) => pickGroup(event.target.value),
              }, ...promptGroupItems.map((item) => h('option', { key: item.id, value: item.id }, item.label)))),
          // 第二层：组内条目，同样是宿主的 Menu 下拉（与第一层同款胶囊触发器），
          // 只是打开后限高 264px，超出在浮层里滚动——19 条也不会拉满一屏。
          h('div', { className: 'qs-prompt-filters' },
            h('span', { className: 'qs-prompt-filter-name' }, '提示词'),
            hasPrimitive('Menu')
              ? h(ui.Menu, {
                open: pickOpen,
                anchor: promptPickAnchor,
                items: promptItemChoices,
                selectedId: promptPick,
                onSelect: pickPrompt,
                onClose: () => setPickOpen(false),
                align: 'start',
                portal: true,
              })
              : h('select', {
                className: 'qs-input',
                value: promptPick,
                'aria-label': '选择要改写的提示词',
                onChange: (event) => {
                  if (event.target.value !== '') pickPrompt(event.target.value)
                },
              },
                h('option', { value: '' }, '选择提示词'),
                ...promptItemChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label)))),
          h('div', { className: 'qs-prompt-editor' },
            h('div', { className: 'qs-prompt-editor-head' },
              h('span', { className: 'qs-prompt-editor-name' },
                promptPicked ? promptPicked.label : '还没选条目'),
              ...(promptPicked
                ? [h('span', {
                  className: promptHasOverride(promptPicked)
                    ? 'qs-prompt-state qs-prompt-changed'
                    : 'qs-prompt-state',
                }, promptHasOverride(promptPicked) ? '* 已覆盖' : '默认')]
                : []),
              ...(promptPicked?.caution === true
                ? [h('span', { className: 'qs-prompt-state' }, '谨慎')]
                : [])),
            h('textarea', {
              className: 'qs-textarea',
              value: promptDraft,
              spellCheck: false,
              placeholder: '选中上面的提示词后，这里会显示当前生效的提示词。',
              onChange: (event) => setPromptDraft(event.target.value),
            }),
            ...(promptPicked?.caution === true
              ? [h('p', { className: 'qs-desc qs-caution', style: { display: 'block', margin: '8px 0 0' } },
                // 槽位模板条目有自己的针对性提醒（{minutes}/{now} 别删），覆盖通用文案。
                typeof promptPicked?.cautionNote === 'string' && promptPicked.cautionNote !== ''
                  ? promptPicked.cautionNote
                  : '谨慎修改：该提示词用于防范具体事故（防注入、占位符发进群、图片判定的档位），修改提示词会影响防范效果。')]
              : []),
            h('div', { className: 'qs-prompt-actions' },
              h(ActionButton, {
                variant: 'primary', size: 'sm', disabled: promptPick === '',
                onClick: () => {
                  const item = catalogById(promptPick)
                  if (!item) return
                  const text = promptDraft.trim()
                  const next = { ...promptOverrides }
                  // 空串或跟内置原文相同都不写覆盖，配置里不留冗余项。
                  if (text === '' || text === item.source.trim()) delete next[promptPick]
                  else next[promptPick] = text
                  setPromptOverrides(next)
                  setPromptDraft(typeof next[promptPick] === 'string' ? next[promptPick] : item.source)
                },
              }, '暂存这一条'),
              h(ActionButton, {
                variant: 'outline', size: 'sm', disabled: promptPick === '',
                onClick: () => promptResetOne(promptPick),
              }, '恢复默认'),
              ...(covered.length > 0
                ? [h(ActionButton, {
                  variant: 'outline', size: 'sm',
                  onClick: () => {
                    setPromptOverrides({})
                    setPromptPick('')
                    setPromptDraft('')
                  },
                }, '全部恢复默认')]
                : []),
              h('span', { className: 'qs-desc' }, '暂存后别忘了点底部「保存设置」')
            )
          ),
          h('details', { className: 'qs-prompt-locked' },
            h('summary', null, '这几句改不了（改一个字符就破协议）'),
            h('ul', null,
              h('li', null, '[群聊记录（最近 N 条，旧 → 新；✓ = 你已经回应过）] —— 带条数，每次都不一样；'),
              h('li', null, '[昵称 (openid)] 正文前缀 —— 看门狗靠它配对、工具权限靠它认群聊会话；'),
              h('li', null, 'Image: <路径> 行前缀 —— 图片保护的引用识别只认这个写法；'),
              h('li', null, '[图片×N]、[图片×N（已过滤，看不到内容）] —— 判词规则和回归测试都按它匹配；'),
              h('li', null, '【判断对象】这类小节标题、只输出一个词：YES 或 NO —— 输出协议，改了模型就不按格式答。')))
        )
      )

      return h('div', { className: 'qs-root' },
        h('style', null, CSS),
        h('header', { className: 'qs-head' },
          h('h2', null, 'QQ 机器人套件'),
          h('p', null, '一个页面管：它什么时候说话、看到什么、怎么判断、能在哪跑。')
        ),

        // 大区切换：固定四格，不再随回复模式增减（语义参数常驻，切模式只是不生效）。
        h(Tabs, {
          items: TABS,
          value: view,
          onChange: changeView,
          label: '设置分区',
        }),

        // 四个页签的内容都挂在这个 tabpanel 里：SegmentedTabs 用 item.panelId 生成
        // aria-controls，用 item.id 当页签按钮的 id，两边在这里对上，引用就不悬空。
        h('div', {
          className: 'qs-panel',
          id: 'qs-panel',
          role: 'tabpanel',
          'aria-labelledby': `qs-tab-${view}`,
        },

        // ══════════════════════════════════════════════════════════════
        // 页签 1 · 回复与节奏：它什么时候说话
        // ══════════════════════════════════════════════════════════════
        view === 'rhythm' ? h(react.Fragment, null,

        // ── 怎么叫它：名字和唤醒词是同一件事，别被模式卡隔开 ──
        h(GroupTitle, { title: '怎么叫它' }),
        // qqbot_bot_profile 的启停在「插件」页面控制（qqbot-suite-self 子插件，
        // 默认停用），设置页不放开关、也不显示状态：插件启用时下面这行
        // 自然多出「自动获取」按钮，停用时只有输入框。
        h(Row, {
          stacked: true,
          title: '机器人名字',
          desc: '群聊里有人按名字叫它（含去掉 Bot/机器人/助手 后缀的短称）、语义判断提示词、'
            + '群聊历史里它自己发言的标记，都用这个名字。留空 = 只靠 @、引用和下面的唤醒词。',
          children: h('span', { style: { display: 'block' } },
            h('span', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
              h(TextInput, {
                id: 'qs-bot-name',
                wrapClass: 'qs-grow',
                value: botName,
                placeholder: '例如：小助手',
                maxLength: 64,
                ariaLabel: '机器人名字',
                onChange: setBotName,
              }),
              selfActive ? h(ActionButton, {
                variant: 'outline',
                size: 'sm',
                disabled: botNameFetchBusy,
                onClick: fetchBotName,
              }, botNameFetchBusy ? '获取中…' : '自动获取') : null,
            ),
            h('span', {
              className: 'qs-desc',
              style: { display: 'block', marginTop: '4px' },
            }, selfActive
              ? '「自动获取」将从 QQ 官网获取机器人当前名字，获取后需要点击保存按钮才能保存。'
              : '在「插件」页面启用 qqbot-suite-self（qqbot_bot_profile 工具），这里会出现「自动获取」按钮。'
            ),
            botNameNote === null ? null : h('span', {
              className: botNameNote.kind === 'error' ? 'qs-field-err' : 'qs-desc',
              style: { display: 'block', marginTop: '4px' },
            }, botNameNote.text),
          ),
        }),

        h(Row, {
          stacked: true,
          title: '自定义唤醒词',
          desc: '每行一个，除了机器人名字以外其他唤醒词都可以填入',
          children: h('textarea', {
            id: 'qs-wake-words',
            className: 'qs-textarea',
            value: wakeWords,
            spellCheck: false,
            placeholder: '输入其他唤醒词，每行一个',
            onChange: (event) => setWakeWords(event.target.value),
          }),
        }),

        // ── 回复模式：三种触发策略，卡下面逐条说明，切换前就能横向比较 ──
        h(GroupTitle, { title: '回复模式' }),
        h('div', { className: 'qs-row qs-row-stack' },
          h('div', { className: 'qs-cubes', role: 'radiogroup', 'aria-label': '群聊回复模式' },
            ...MODES.map((item) => h(ModeCube, {
              key: item.value,
              value: item.value,
              name: item.short,
              label: item.name,
              icon: item.icon,
              current: mode,
              onSelect: requestMode,
            }))
          ),
          h('div', { className: 'qs-modes-desc' },
            ...MODES.map((item) => h('p', { className: 'qs-note', key: item.value },
              h('span', { className: 'qs-mode-name' }, item.name), '：', item.desc
            ))
          ),
          h('p', { className: 'qs-note' },
            '私聊不受唤醒方式限制'
          )
        ),

        // ── 连发合并 ──
        h(GroupTitle, { title: '消息合并' }),
        h(Row, {
          title: '合并多条消息',
          hint: lines([
            '将短时间内同一人发送到多条消息合并成一条交给Agent。',
            '开启后同一人发送到多条消息，间隔都在窗口时间内则会自动合并成一条。中途有人插嘴也不影响合并。如果@它，或者使用唤醒词、引用回复Agent，则会将已经合并的消息全部发送给Agent。最多合并五条消息。',
            '该功能会影响Agent回复速度。哪怕只发了一句话，Agent也会先等待窗口时间结束才开始回复。',
          ]),
          desc: '将短时间内同一人发送到多条消息合并成一条交给Agent',
          control: h(Toggle, {
            checked: mergeOn,
            onChange: setMergeOn,
            label: '合并多条消息',
            title: mergeOn ? '已开启' : '已关闭',
          }),
        }),

        mergeOn ? h(Row, {
          title: '合并消息窗口时间',
          hint: lines([
            '设置合并消息的消息间隔事件。间隔小于窗口时间的消息会被自动合并为一条。',
            '只对没有直接点名Agent的消息生效。@、引用、消息中带唤醒词的消息将会立即发送给Agent。',
          ]),
          desc: '设置合并消息的窗口时间。同一人发送的两条消息小于窗口时间则会合并。',
          control: h(NumberField, {
            id: 'qs-merge-seconds',
            value: mergeSeconds,
            min: 1,
            max: 600,
            step: 1,
            onChange: setMergeSeconds,
            unit: '秒',
          }),
        }) : null,

        // ── 处理超时自动中断 ──
        h(GroupTitle, { title: '超时中断' }),
        h(Row, {
          title: '超时中断',
          desc: '仅群聊生效。一条消息如果Agent处理时间过久会自动终端。避免有坏人让Agent干算圆周率之类极长且无意义的事情。',
          control: h(Toggle, { checked: watchEnabled, onChange: setWatchEnabled, label: '超时中断' }),
        }),
        h(Row, {
          title: '超时阈值',
          desc: '保存后从下一条收到的群消息生效；不影响正在处理的消息。',
          control: h(NumberField, {
            id: 'qs-watch-seconds',
            value: watchSeconds,
            min: 3,
            max: 120,
            step: 1,
            onChange: setWatchSeconds,
            unit: '秒',
          }),
        }),
        h(Row, {
          stacked: true,
          title: '超时提示文案',
          desc: '可以用 {seconds} 占位，会换成实际阈值；留空就用默认文案。',
          children: h(TextInput, {
            id: 'qs-watch-message',
            wrapClass: 'qs-inputbox',
            value: watchMessage,
            spellCheck: false,
            ariaLabel: '超时提示文案',
            placeholder: '⏱ 这条想太久了（超过 {seconds} 秒），先中断。拆小一点再问我一次？',
            onChange: setWatchMessage,
          }),
        }),

        // ── 冷场主动发言：默认关，整组收进折叠块，收起来只占一行 ──
        // 顺序：开关 → 模式 → 触发（等回复时长）→ 频率（冷却 / 每天 / 活跃时段）→ 行为 → 记录。
        h(Collapse, {
          title: '冷场主动发言',
          badge: idleOn ? '已开启' : '已关闭',
        },
          h(Row, {
            title: '冷场主动发言',
            hint: lines([
              '触发条件：最后一条消息被语义识别判定为不回，且已经安静超过一定时间。',
              '触发后做什么由模式决定：只接上（补回那条）、只找话题，或接上后还没人接、再找一次话题。',
              '注意：开启后 Agent 仍然可能选择不回复（空输出 = 什么都不发）。',
            ]),
            desc: '群里有人说话没被回、安静一段时间后，让 Agent 自己决定要不要接一句。默认关闭。',
            control: h(Toggle, { checked: idleOn, onChange: setIdleOn, label: '冷场主动发言' }),
          }),

          idleOn ? h(Row, {
            title: '冷场模式',
            desc: IDLE_MODE_LABELS[idleMode] ?? '只接上',
            control: h(MenuSelect, {
              id: 'qs-idle-mode',
              value: idleMode,
              options: IDLE_MODES,
              onChange: setIdleMode,
              ariaLabel: '冷场模式',
            }),
          }) : null,

          idleOn ? h(Row, {
            title: '等回复时长',
            hint: '被语义判定不回的那条消息说完之后，安静多久才算「没人接」。最长支持 30 分钟。',
            desc: '安静多久判定为冷场。范围 1–30 分钟。',
            control: h(NumberField, {
              id: 'qs-idle-minutes',
              value: idleMinutes,
              min: 1,
              max: 30,
              step: 1,
              onChange: setIdleMinutes,
              unit: '分钟',
            }),
          }) : null,

          idleOn && idleMode === 'chain' ? h(Row, {
            title: '链式找话题等待',
            hint: '从「接上」触发那一刻起算。到点还是没人说话，就让 Agent 换个角度再抛一次话头；'
              + '有人接了话（说了任何话），这一轮就直接结束。链深锁死 1：找话题之后不会再接第三步。',
            desc: '接上之后等多久才找话题。范围 1–120 分钟，默认 15。',
            control: h(NumberField, {
              id: 'qs-idle-chat-minutes',
              value: idleChatMinutes,
              min: 1,
              max: 120,
              step: 1,
              onChange: setIdleChatMinutes,
              unit: '分钟',
            }),
          }) : null,

          idleOn ? h(Row, {
            title: '冷却时间',
            hint: lines([
              '触发冷场回复后，冷却一段时间，避免防冷场频繁触发。',
              '该功能与发言次数共同决定发言上限。无论先触发哪个限制，Agent当日都不会再次触发防冷场功能。',
            ]),
            desc: '触发防冷场功能后，冷却多久才能触发下一次。范围 1–240 分钟，默认 60。',
            control: h(NumberField, {
              id: 'qs-idle-cooldown',
              value: idleCooldown,
              min: 1,
              max: 240,
              step: 1,
              onChange: setIdleCooldown,
              unit: '分钟',
            }),
          }) : null,

          idleOn ? h(Row, {
            title: '接话次数',
            desc: '每群每天最多「接上」几次（补回被拦下的那条）。到点当天不再接。',
            control: h(NumberField, {
              id: 'qs-idle-daily',
              value: idleDaily,
              min: 1,
              max: 20,
              step: 1,
              onChange: setIdleDaily,
              unit: '次',
            }),
          }) : null,

          idleOn && idleMode !== 'recall' ? h(Row, {
            title: '找话题次数',
            desc: '每群每天最多主动找话题几次。它这一句发出去之后就算一次，'
              + '群里没人接也不再追加——没人理还继续说，那就成自言自语了。',
            control: h(NumberField, {
              id: 'qs-idle-chat-daily',
              value: idleChatDaily,
              min: 1,
              max: 20,
              step: 1,
              onChange: setIdleChatDaily,
              unit: '次',
            }),
          }) : null,

          // 起止时间合成一行：本来就是同一个区间，拆两行只是把「跨夜 / 全天」的规则讲了两遍。
          idleOn ? h(Row, {
            title: '活跃时段',
            desc: '左闭右开，填小时；起点大于终点表示跨夜（例如 22 到 6）。结束填 24 表示到当天结束，'
              + '起止填一样 = 全天不限。',
            control: h('span', { className: 'qs-hours' },
              h(NumberField, {
                id: 'qs-idle-from',
                value: idleHourStart,
                min: 0,
                max: 23,
                step: 1,
                onChange: setIdleHourStart,
              }),
              h('span', { className: 'qs-unit' }, '—'),
              h(NumberField, {
                id: 'qs-idle-to',
                value: idleHourEnd,
                min: 0,
                max: 24,
                step: 1,
                onChange: setIdleHourEnd,
              }),
              h('span', { className: 'qs-unit' }, '点')
            ),
          }) : null,

          idleOn ? h(Row, {
            title: '重启后补回之前的消息',
            hint: lines([
              '群聊历史是落盘的，重启会回填。开着的情况下，重启前最后那条「有人说话、但没回」的消息',
              '只要还没超过活跃时段和「3 小时内」的限度，就会被当成冷场补一次。',
              '',
              '关掉的话，只有本次启动之后收到的消息才会触发——重启期间的空档直接作废。',
              '平台不保留离线消息，所以无论开关如何，机器人在线时没收到的东西都补不回来。',
            ]),
            desc: idleCatchUp
              ? '重启后也处理启动前收到、当时没回的消息。'
              : '只处理本次启动之后收到的消息，重启前的记录不再补。',
            control: h(Toggle, { checked: idleCatchUp, onChange: setIdleCatchUp, label: '重启后补回之前的消息' }),
          }) : null,

          // 冷场是独立触发源，不经过语义判定（否则「补回被拦下的那条」会自己把自己否掉）。
          // 所以它的记录单独一列：混进「该不该回」的统计会污染漏判样本。
          idleOn ? h(Row, {
            stacked: true,
            title: '最近的主动发言',
            hint: lines([
              '这里只记「防冷场」触发的动作，不含普通回复；带「（手动）」的是点了下面「立即回复」的那几次。',
              '它不经过语义判定——要补回的那条本来就是语义判成「不用回」的，再过一遍永远是否决。',
              '',
              '「没发出去」一般是这几种：agent 觉得不用说话（空输出）、模型输出了「（沉默）」这类占位符被拦下、',
              '或者这一轮 agent 忙不过来。只保留最近 20 条；记录落盘在 logs/ 下（每行带时间戳），重启 / 重载都在。',
            ]),
            desc: '冷场触发不经过语义判断，所以单独记在这里，不计入「该不该回」的统计。',
            children: [
              h('div', {
                key: 'bar',
                style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px', flexWrap: 'wrap' },
              },
                h(ActionButton, {
                  variant: 'outline',
                  size: 'sm',
                  disabled: idleRefreshBusy,
                  onClick: refreshIdle,
                }, idleRefreshBusy ? '刷新中…' : '刷新'),
                // 立即回复不是「强制它说话」：触发条件和自动冷场完全一样，
                // 只是把「等够 N 分钟」换成「现在」。说不说、说什么仍归 agent 自己定。
                h(ActionButton, {
                  variant: 'outline',
                  size: 'sm',
                  disabled: idleFireBusy || idlePicked === null,
                  onClick: fireIdleNow,
                  title: '不等阈值和冷却，现在就把这个群最后一条消息按冷场链路交给 agent',
                }, idleFireBusy ? '触发中…' : '立即回复'),
                idleGroups.length > 1 ? h(MenuSelect, {
                  id: 'qs-idle-group',
                  value: idleGroupPick,
                  options: idleGroups.map((item, index) => ({
                    value: item.group,
                    label: `${item.name === '' ? '群' : item.name} · `
                      + (typeof item.time === 'string' && item.time !== '' ? item.time : `#${index + 1}`),
                  })),
                  onChange: setIdleGroupPick,
                  ariaLabel: '冷场目标群',
                }) : null,
              ),
              idlePicked !== null ? h('p', { className: 'qs-note', key: 'target' },
                `将用「${idlePicked.name === '' ? '某人' : idlePicked.name}」`
                + (typeof idlePicked.time === 'string' && idlePicked.time !== '' ? ` ${idlePicked.time}` : '')
                + ` 说的「${idlePicked.text === '' ? '（没有正文）' : idlePicked.text}」去触发：`
                + (idlePicked.answered === true ? '它已经回过这条，会按「自己找话」走。' : '这条还没被回过，按「补回」走。')
              ) : h('p', { className: 'qs-note', key: 'target' },
                // 群历史环是纯内存（重启即空），所以按钮会在启动后一段时间里灰着。
                // 不写清原因，用户只会看到「按钮点不了」。
                '目前没有可选目标：冷场历史存在内存里，dsh 启动后要收到群里第一条消息，'
                + '这个群才会出现在这里（启动前聊过的不会自动补回来）。',
              ),
              idleFireNote !== null ? h('p', {
                className: idleFireNote.kind === 'ok' ? 'qs-note' : 'qs-note-err',
                key: 'fire-note',
              }, idleFireNote.text) : null,
              h('div', { className: 'qs-status', key: 'list' },
              ...(idleRecent.length === 0
                ? [h('span', { className: 'qs-status-val', key: 'none' }, '还没有主动说过话。')]
                : idleRecent.slice(0, 8).flatMap((item, index) => [
                  h('span', { className: 'qs-status-key', key: `k${index}` },
                    // 记录自带 YYYY-MM-DD HH:mm:ss（后端补算旧行），跨天也分得清先后。
                    typeof item?.time === 'string' && item.time !== ''
                      ? item.time
                      : (Number.isFinite(item?.at) ? new Date(item.at).toLocaleString() : `#${index + 1}`)
                  ),
                  h('span', { className: 'qs-status-val', key: `v${index}` }, idleRowLabel(item)),
                ]))
              ),
            ],
          }) : null,
        ),

        ) : null,

        // ══════════════════════════════════════════════════════════════
        // 页签 2 · 消息与上下文：它看到什么、发出去什么样
        // ══════════════════════════════════════════════════════════════
        view === 'contents' ? h(react.Fragment, null,

        // ── 群聊图片 ──
        h(GroupTitle, { title: '群聊图片管理' }),
        h(Row, {
          title: '图片识别模式',
          desc: imageMode === 'ignore'
            ? '不接收图片消息，Agent也不知道有人发送了图片。如果是一条文字+图片的消息，Agent会看到文字+占位符。'
            : imageMode === 'placeholder'
              ? '消息正文只保留 [图片×N（已过滤，看不到内容）] 的占位符，Agent 只知道前面发了图片，但看不到图。'
              : '接收到图片后，将图片路径加入消息中，让 Agent 自己查看。',
          control: h(MenuSelect, {
            id: 'qs-image-mode',
            value: imageMode,
            options: IMAGE_MODES,
            onChange: setImageMode,
            ariaLabel: '群聊图片',
          }),
        }),

        // 只在「交给 agent 自己读图」时有意义：另外两种模式图片根本不下载，没有路径可召回。
        imageMode === 'agent' ? h(Row, {
          title: '图片消息分批',
          desc: '相邻两张图片的发送间隔超过这个值，就算两批。被拦下的图也照样记；之后有人让你看「刚才那张」，按批把路径补给你。',
          control: h(NumberField, {
            id: 'qs-recall-gap',
            value: recallGap,
            min: 1,
            max: 60,
            step: 1,
            onChange: setRecallGap,
            unit: '分钟',
          }),
        }) : null,
        imageMode === 'agent' ? h(Row, {
          title: '消息内历史图片数量限制',
          desc: '一次最多把几张历史图片的本地路径交给 Agent（从最新一批往前取）。',
          control: h(NumberField, {
            id: 'qs-recall-max',
            value: recallMax,
            min: 1,
            max: 20,
            step: 1,
            onChange: setRecallMax,
            unit: '张',
          }),
        }) : null,

        // ── 会话内图片重放管理（强力管理）──
        // agent 读过的图会以图片块留在会话历史里，声明支持看图的模型每轮请求都会把
        // 这些像素重放出去；某些供应商的图片审核会拦历史图，导致该模型在这个会话上
        // 每轮必挂。本功能把超出保留窗口的最老图片在请求前转为占位符（不可逆）。
        h(Row, {
          title: '会话内图片重放管理',
          desc: replayMode === 'off'
            ? '关闭：历史图片按官方默认机制处理。开启后，超出下方数量限制的较老图片会在请求前永久转为占位符，避免被模型供应商的图片审核拦截。'
            : '已开启：每次请求前检查群聊会话的重放窗口，超出数量限制的最老图片将永久转为占位符（对所有模型生效，不可恢复，调大数量也不会还原）。',
          control: h(MenuSelect, {
            id: 'qs-replay-mode',
            value: replayMode,
            options: REPLAY_MODES,
            onChange: setReplayMode,
            ariaLabel: '会话内图片重放管理',
          }),
        }),
        replayMode !== 'off' ? h(Row, {
          title: '重放窗口数量',
          desc: '允许最近多少张图片的原始信息进入会话：只有最新的 N 张图片以原始像素随请求发送，更早的图片转为占位文本（附本地路径，Agent 仍可主动重读）。当前群聊会话里已积累的历史图片会按从老到新的顺序逐轮清理。',
          control: h(NumberField, {
            id: 'qs-replay-keep',
            value: replayKeep,
            min: 1,
            max: 200,
            step: 1,
            onChange: setReplayKeep,
            unit: '张',
          }),
        }) : null,
        replayMode === 'groups' ? h(Row, {
          stacked: true,
          title: '生效群聊',
          desc: '勾选立即生效（自动保存，不用点下方保存条）；只有勾选群的会话执行重放管理，其他群聊、私聊和编辑器里的会话不受影响。列表来自本地群名记录，点「刷新群名」把最近聊过的几个群的群名并入记录——已有记录不会被删除；机器人从没收到过消息的群不会出现在这里。群 ID 绑定当前机器人，换机器人（AppID）后要重新勾选。',
          children: [
            h('div', {
              key: 'bar',
              style: { display: 'flex', alignItems: 'center', gap: '10px' },
            },
              h(ActionButton, {
                variant: 'outline',
                size: 'sm',
                disabled: replayNamesBusy,
                onClick: refreshReplayNames,
              }, replayNamesBusy ? '刷新中…' : '刷新群名'),
              h('span', { className: 'qs-desc' },
                `记录里 ${replayItems.length} 个群 · 已勾选 ${replayGroupsList.length} 个`),
            ),
            replayNamesNote === null ? null : h('span', {
              key: 'note-names',
              className: replayNamesNote.kind === 'error' ? 'qs-field-err' : 'qs-desc',
              style: { display: 'block', marginTop: '6px' },
            }, replayNamesNote.text),
            replaySaveNote === null ? null : h('span', {
              key: 'note-save',
              className: replaySaveNote.kind === 'error' ? 'qs-field-err' : 'qs-desc',
              style: { display: 'block', marginTop: '6px' },
            }, replaySaveNote.text),
            // 固定高度的「textarea 样子」多选列表：群名为主文案，悬停看群 ID。
            // 内联样式而不是动 CSS 模板串——那是一整个反引号模板，加注释容易踩雷。
            h('div', {
              key: 'list',
              style: {
                height: '180px',
                overflowY: 'auto',
                border: '1px solid var(--qs-line, rgba(128,128,128,0.25))',
                borderRadius: '8px',
                padding: '4px 12px',
                marginTop: '8px',
              },
            },
              replayItems.length === 0
                ? h('div', { className: 'qs-empty' },
                  '记录里还没有群。机器人处理过群消息后，点「刷新群名」把最近的群记进来。')
                : replayItems.map((row) => h('label', {
                  key: row.id,
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '6px 0',
                    borderBottom: '1px solid var(--qs-line, rgba(128,128,128,0.15))',
                    cursor: 'pointer',
                  },
                },
                  h('input', {
                    type: 'checkbox',
                    checked: row.checked,
                    disabled: replaySaveBusy,
                    onChange: () => toggleReplayGroup(row.id),
                  }),
                  withTip(h('span', {
                    style: {
                      flex: 1,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                    title: hasPrimitive('Tooltip') ? undefined : row.id,
                  }, row.label), row.id, { openOnClick: true }),
                )),
            ),
          ],
        }) : null,

        // ── 媒体缓存（跟着图片走：文件留多久直接决定历史图片能召回几张） ──
        h(GroupTitle, { title: '本地缓存管理' }),
        h(Row, {
          title: '缓存文件数',
          hint: lines([
            '保存后将按照设置立即清理一次，之后插件每分钟检查一次数量。从最早接收的文件开始清理。',
            '下载时间 5 分钟之内的不动，避免 Agent 正在看图时被清掉。机器人自己的头像不计数也不删。',
            '',
            '这个数同时决定「历史图片最多能召回几张」。',
          ]),
          desc: '官方插件每天清理一次图片缓存。加入数量限制避免接收大量图片。',
          control: h(NumberField, {
            id: 'qs-media-max',
            value: maxFiles,
            min: 1,
            max: 5000,
            step: 10,
            onChange: setMaxFiles,
            unit: '个',
          }),
        }),
        h('div', { className: 'qs-row' },
          h('div', { className: 'qs-rowtext' },
            h('span', { className: 'qs-title' }, '当前缓存大小'),
            h('span', { className: 'qs-desc' },
              `${state.media?.files ?? 0} 个文件`
              + (typeof state.media?.bytes === 'number' && state.media.bytes > 0
                ? `，约 ${(state.media.bytes / 1024 / 1024).toFixed(1)} MB`
                : ''),
              ' · ',
              h('span', { className: 'qs-mono' }, state.media?.dir ?? '')
            )
          )
        ),

        // ── 群聊上下文 ──
        h(GroupTitle, {
          title: '群聊上下文管理',
          hint: '在消息中插入群聊历史记录，帮助 Agent 更好的理解上下文。',
        }),
        h(Row, {
          title: '历史消息投放方式',
          hint: lines([
            '决定群历史以什么形式给到 Agent。',
            '',
            '拼进正文（默认）：历史记录拼接在消息正文里，和现状完全一样。',
            '',
            '注入历史：正文只保留本次收到的消息，群历史作为独立的消息事件注入到会话中，由 Agent 在每次生成前读到。图片仍走正文。',
            '',
            '全部注入：历史、图片、冷场策略全部改为注入，正文只保留本次消息。这是实验性档位，会改变 agent 看到消息的方式，出现异常请切回「拼进正文」。',
            '',
            '后两档为实验性功能，切换后立即生效（无需重启），可随时切回默认做对比。',
          ]),
          desc: '选择群历史交给 Agent 的方式。',
          control: h(MenuSelect, {
            id: 'qs-hist-mode',
            value: histMode,
            options: HISTORY_MODE_OPTIONS,
            onChange: setHistMode,
            ariaLabel: '历史消息投放方式',
          }),
        }),
        h(Row, {
          title: '历史消息条数',
          desc: '0 = 不注入（回到官方行为）。',
          control: h(NumberField, {
            id: 'qs-hist-window',
            value: histWindow,
            min: 0,
            max: 50,
            step: 1,
            onChange: setHistWindow,
            unit: '条',
          }),
        }),
        h(Row, {
          title: '历史消息字数限制',
          desc: '超出字数限制后，会减少插入的历史消息。只保留最近几条。',
          control: h(NumberField, {
            id: 'qs-hist-chars',
            value: histChars,
            min: 200,
            max: 8000,
            step: 100,
            onChange: setHistChars,
            unit: '字',
          }),
        }),
        h(Row, {
          title: '保存群聊消息',
          desc: '官方插件将群聊消息保存在内存内。重启dsh后消息消失。开启后插件将历史记录保存在本地，避免重启后无法读取历史消息。',
          control: h(Toggle, { checked: histPersist, onChange: setHistPersist, label: '保存群聊消息' }),
        }),
        h(Row, {
          title: '回应标记',
          desc: '在历史记录块里给Agent已经处理过的消息做标记，省得它把旧话说第二遍。',
          control: h(Toggle, { checked: histMark, onChange: setHistMark, label: '回应标记' }),
        }),
        h('div', { className: 'qs-row' },
          h('div', { className: 'qs-rowtext' },
            h('span', { className: 'qs-title' }, '本地历史记录位置'),
            h('span', { className: 'qs-desc qs-mono' }, state.historyLogPath ?? '')
          )
        ),

        // ── 回复消息类型（发出去长什么样，不是什么时候回） ──
        h(GroupTitle, { title: '回复消息类型' }),
        h(Row, {
          title: '回复消息类型',
          hint: lines([
            '决定Agent发送消息格式。',
            '官方插件默认使用Markdown格式发送消息。旧版QQ只能看到「暂不支持该消息类型，请用手机QQ查看」的提示。',
            '',
            '自动：自动判断消息格式。',
            '一律使用纯文本：所有消息以纯文本格式发送。',
            '一律 Markdown：官方插件行为。所有消息以Markdown格式发送。支持多种排版样式。',
          ]),
          desc: '选择消息发送格式。',
          control: h(MenuSelect, {
            id: 'qs-reply-format',
            value: replyFormat,
            options: REPLY_FORMAT_OPTIONS,
            onChange: setReplyFormat,
            ariaLabel: '回复消息类型',
          }),
        }),

        ) : null,

        // ══════════════════════════════════════════════════════════════
        // 页签 3 · 语义判断：它怎么判断（常驻，不再随模式消失）
        // ══════════════════════════════════════════════════════════════
        view === 'semantic' ? h(react.Fragment, null,

        // 常驻之后必须说清「现在生不生效」，否则改了半天不生效还以为是 bug。
        semanticSelected ? null : h('p', { className: 'qs-warn' },
          `当前回复模式是「${MODES.find((item) => item.value === mode)?.name ?? mode}」，`
          + '这一页的参数只在切到「语义判断」后生效；改完保存不会丢，切回来就继续用。'
        ),

        // 没有可用模型是「整页参数都白搭」的前提，放在最前面，而不是页尾。
        ready ? null : h('p', { className: 'qs-warn' },
          '语义模式需要一个可用的判断模型：先在「设置 → 模型」选一个默认模型，'
          + '或在下面「判断模型」里手动填写 provider/model。'
        ),

        // ── 判断模型 ──
        h(GroupTitle, { title: '判断模型' }),
        h(Row, {
          title: '判断模型',
          desc: ready
            ? (state.modelSource === 'custom'
                ? ['手动指定：', h('span', { className: 'qs-mono' }, state.model ?? ''),
                    state.defaultModel ? `（默认模型：${state.defaultModel}）` : '']
                : ['跟随默认模型：', h('span', { className: 'qs-mono' }, state.model ?? '')])
            : '当前没有可用的模型；语义判断会静默不回复。',
          control: catalog.length > 0
            ? h(MenuSelect, {
                id: 'qs-semantic-model',
                value: showManual ? MODEL_MANUAL : modelPick,
                options: [
                  { value: '', label: state.defaultModel ? `跟随默认模型（${state.defaultModel}）` : '跟随默认模型' },
                  ...catalog.map((item) => ({
                    value: item.value,
                    label: `${item.name} · ${item.providerName}`,
                  })),
                  { value: MODEL_MANUAL, label: '手动填写…' },
                ],
                onChange: (next) => {
                  if (next === MODEL_MANUAL) {
                    // 切到手填时把原值带过去：改一半、改一个字符比从空白重打省事。
                    if (modelText === '') setModelText(modelPick === MODEL_MANUAL ? '' : modelPick)
                    setModelPick(MODEL_MANUAL)
                    return
                  }
                  setModelPick(next)
                  setModelText(next)
                },
                ariaLabel: '判断模型',
              })
            : h(Tag, { tone: catalogLoading ? 'neutral' : 'warning' },
                catalogLoading ? '读取中…' : '手动填写'),
        }),
        showManual ? h(Row, {
          stacked: true,
          title: '模型标识',
          desc: [
            '按 provider/model 填写（例如 deepseek-account/deepseek-flash）；留空 = 跟随默认模型。',
            catalogError !== '' ? `读不到模型列表：${catalogError}` : '',
            modelUnlisted ? '这个模型不在当前可用的列表里，调用会失败（群里会静默不回复）；确认 provider 和模型 id 没写错。' : '',
          ],
          children: h(TextInput, {
            id: 'qs-semantic-model-ref',
            wrapClass: 'qs-inputbox',
            value: modelText,
            spellCheck: false,
            ariaLabel: '模型标识',
            placeholder: 'deepseek-account/deepseek-flash',
            onChange: setModelText,
          }),
        }) : null,

        // ── 判断预算：思考档位 / 输出上限 / 超时是一族，连续排 ──
        h(GroupTitle, { title: '判断预算' }),
        h(Row, {
          title: '思考程度',
          desc: effort === 'off'
            ? '模型强制思考（GLM-5.3、MiniMax M2.x 等）时会自动退回「跟随默认」，并抬高预算重试一次。'
            : '思考内容也算进 max-token；正文被截断会自动加长重试一次，日志里能看到实际档位。',
          control: h(MenuSelect, {
            id: 'qs-effort',
            value: effort,
            options: EFFORTS,
            onChange: setEffort,
            ariaLabel: '思考程度',
          }),
        }),
        h(Row, {
          title: '单次输出上限',
          desc: '这是「思考 + 正文」的总预算。',
          control: h(NumberField, {
            id: 'qs-max-tokens',
            value: maxTokens,
            min: 16,
            max: 8192,
            step: 16,
            onChange: setMaxTokens,
            unit: 'token',
          }),
        }),
        h(Row, {
          title: '单次判断超时',
          desc: '超时按「不是在叫它」处理，避免卡住群消息。毫秒，最少 1000，最多 1800000（30 分钟）。',
          control: h(NumberField, {
            id: 'qs-timeout',
            value: timeoutMs,
            min: 1000,
            max: 1800000,
            step: 500,
            onChange: setTimeoutMs,
            unit: 'ms',
          }),
        }),

        // ── 判断上下文 ──
        h(GroupTitle, {
          title: '判断上下文',
          hint: '只影响判断模型看到的记录，和「消息与上下文」里喂给 agent 的那份是两回事。',
        }),
        h(Row, {
          title: '参考最近消息条数',
          desc: '只影响语义判断时喂给模型的群聊历史。',
          control: h(NumberField, {
            id: 'qs-max-history',
            value: maxHistory,
            min: 0,
            max: 30,
            onChange: setMaxHistory,
            unit: '条',
          }),
        }),
        h(Row, {
          title: '新话题间隔',
          desc: '判定时聊天记录带发送时间：跟上一段间隔超过这个分钟数就算换了话题，'
            + '「紧跟着它说话的短反应算在叫它」那条规则不再生效，只有明确点名/回应才判「回」。',
          control: h(NumberField, {
            id: 'qs-stale-minutes',
            value: staleMinutes,
            min: 1,
            max: 1440,
            onChange: setStaleMinutes,
            unit: '分钟',
          }),
        }),

        // ── 语义诊断：调试用，收起只占一行 ──
        h(Collapse, {
          title: '语义诊断',
          note: '重放 / 标注 / 丢弃 thinking',
          badge: lastJudge ? verdictLabel(lastJudge.verdict) : '暂无记录',
        },
          h(Row, {
            title: '丢弃 thinking',
            desc: discardThinking
              ? '推理内容不写进语义日志、也不参与判断，只记长度。'
              : '推理内容最多 400 字写进语义日志，方便调提示词；判断仍然只看正文。',
            control: h(Toggle, {
              checked: discardThinking,
              onChange: setDiscardThinking,
              label: '丢弃 thinking',
              title: discardThinking ? '丢弃' : '写入日志',
            }),
          }),

          // ── 语义调试：重放某一次判断，保留 thinking ──
          h('div', { className: 'qs-block' },
            h('div', { className: 'qs-block-head' },
              h('div', { className: 'qs-rowtext' },
                h('span', { className: 'qs-title' }, '语义调试：重放判断'),
                h('span', { className: 'qs-desc' },
                  lastJudge
                    ? `最近一次：${new Date(lastJudge.at).toLocaleTimeString()} · ${lastJudge.sender ?? '某人'} · `
                      + `${lastJudge.text || '（空消息）'} → ${verdictLabel(lastJudge.verdict)} · ${lastJudge.ms ?? '?'}ms`
                    : '还没有判断记录。语义模式下，群里发一条不叫它的消息，被判断过一次之后就能重放。'
                )
              ),
              h('div', { className: 'qs-ctrl' },
                h(Segmented, {
                  id: 'qs-replay-effort',
                  value: replayEffort,
                  label: '重放时的思考档位',
                  onChange: setReplayEffort,
                  options: [
                    { value: 'off', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' },
                  ],
                }),
                h(ActionButton, {
                  variant: 'outline',
                  size: 'sm',
                  disabled: replayBusy || !ready || lastJudge === undefined,
                  onClick: () => replay(''),
                }, replayBusy && replayRow === '' ? '重放中…' : '重放这次判断')
              )
            ),
            h('p', { className: 'qs-note' },
              '拿这条消息的上下文，用当前提示词再判一次（改完提示词立刻能在这里看到效果），'
              + '这次保留思考。不写日志、不影响真实判定，也不占语义调用计数。'
              + '想重放更早的某一条，直接在下面的聊天记录里点每行的「重放」。'
            ),
            ready ? null : h('p', { className: 'qs-warn' }, '当前没有可用的判断模型，重放会失败。'),
            replayError ? h('p', { className: 'qs-warn' }, replayError) : null,
            replayResult === null || replayResult === undefined
              ? null
              : h('div', {
                  className: 'qs-block',
                  ref: replayResultRef,
                  style: { borderBottom: 'none', paddingBottom: 0 },
                },
                  h('div', { className: 'qs-status' },
                    h('span', { className: 'qs-status-key' }, '重放对象'),
                    h('span', { className: 'qs-status-val' },
                      `${new Date(replayResult.requested.at).toLocaleString()} · `
                      + `${replayResult.requested.sender || '某人'} · `
                      + `${replayResult.requested.text || '（空消息）'}`
                      + `　当时判 ${verdictLabel(replayResult.requested.verdict)}`
                    ),
                    h('span', { className: 'qs-status-key' }, '重放结论'),
                    h('span', { className: 'qs-status-val' },
                      `${verdictLabel(replayResult.verdict)}（模型原始返回：${replayResult.answer || '空'}）`
                    ),
                    h('span', { className: 'qs-status-key' }, '档位 / 预算'),
                    h('span', { className: 'qs-status-val qs-mono' },
                      `${replayResult.effort} / ${replayResult.maxTokens} tokens`
                      + ` · finish=${replayResult.finish}`
                      + (replayResult.retried ? ` · 重试：${replayResult.retried}` : '')
                    ),
                    h('span', { className: 'qs-status-key' }, '耗时 / 思考'),
                    h('span', { className: 'qs-status-val' },
                      `${replayResult.ms}ms · 思考 ${replayResult.reasoningChars} 字`
                      // 语言检测：提示词要求「必须用中文思考」，这里直接给出这次到底是不是中文，
                      // 不用人眼读完整段推理。
                      + (replayResult.reasoningLang === 'chinese'
                        ? ' · 中文'
                        : replayResult.reasoningLang === 'english'
                          ? ' · 英文（已按加强提示词重试仍为英文，考虑换模型）'
                          : '')
                    ),
                    h('span', { className: 'qs-status-key' }, '重放对象'),
                    h('span', { className: 'qs-status-val' },
                      REPLAY_SOURCES[replayResult.requested.source] ?? REPLAY_SOURCES.judge
                    ),
                    h('span', { className: 'qs-status-key' }, '这次发的提示词'),
                    h('span', { className: 'qs-status-val' },
                      REPLAY_PROMPT_SOURCES[replayResult.requested.promptSource] ?? REPLAY_PROMPT_SOURCES.current
                    )
                  ),
                  replayResult.requested.systemUpdated === true
                    ? h('p', { className: 'qs-note' },
                        'system 已按当前模板重发：这条当时用的是旧版提示词，所以重放结果和「当时判的」不可直接对比。'
                      )
                    : null,
                  replayResult.requested.reconstructed === true
                    ? h('p', { className: 'qs-warn' },
                        '这一条当时没留下完整输入，system + 上下文是按当前模板和聊天记录重建的；'
                        + '能看出模型怎么想，但别把它当成当时逐字节的输入。'
                      )
                    : null,
                  h('div', { className: 'qs-rowtext' },
                    h('span', { className: 'qs-title' }, '思考过程'),
                    h(CodeText, {
                      code: replayResult.reasoning
                        || '（这次没有返回思考内容：模型没输出 reasoning，或该档位对它相当于关闭思考）',
                    })
                  ),
                  h('details', { className: 'qs-details' },
                    h('summary', null, '看这次提交给模型的 system + 上下文'),
                    h(CodeText, {
                      code: `【system】\n${replayResult.system}\n\n【prompt】\n${replayResult.prompt}`,
                    })
                  )
                )
          ),

          // ── 聊天记录：挑一条重放 / 标注该回或不回 ──
          h('div', { className: 'qs-block', style: { borderBottom: 'none' } },
            h('div', { className: 'qs-block-head' },
              h('div', { className: 'qs-rowtext' },
                h('span', { className: 'qs-title' }, '聊天记录：重放某一条 / 标注「该回」或「不回」'),
                h('span', { className: 'qs-desc' },
                  `从聊天记录文件里读最近 ${state.semanticMisses?.limit ?? 80} 条群消息（含已经回过的），`
                  + '外加聊天记录落盘之前、从语义日志里捞回来的判定；重启也还在。'
                  + '每行能重放（看它当时怎么想的），标注按钮只给一侧：没回过的行给「该回」（该回却没回），'
                  + '已经回过的行（标「已回」）给「不回」（回了其实不该回）——'
                  + '两类一起喂给之后改提示词，才既不会越调越吵、也不会越调越装死。'
                  + '机器人自己的回复也在列表里（灰底），只作上下文；冷场触发的那一轮回复会多一个「冷场」标签。'
                  + '图片行后面带文件名，方便认出是哪张图。'
                )
              ),
              h(Tag, { tone: 'neutral' },
                `该回 ${missReplyCount} · 不回 ${missSilentCount}`
              )
            ),
            missPersist ? null : h('p', { className: 'qs-warn' },
              '聊天记录落盘已关闭（消息与上下文 → 落盘保存），这里没有可重放的记录。'
            ),
            replayById ? null : h('p', { className: 'qs-warn' },
              '后端还是旧版本（不认「重放这一条」）：先重载插件、再刷新这一页，按钮才会可用。'
            ),
            missRows.length === 0
              ? h('p', { className: 'qs-note' },
                  missPersist ? '聊天记录里还没有群消息。群里聊几句再回来。' : ''
                )
              : h('div', { className: 'qs-misses' },
                  ...missRows.map((item) => {
                    const answered = item.answered === true
                    // 标注方向只露一侧，按 agent 当时有没有回这条决定：
                    //   没回 → 「该回」（漏判样本）；回过 → 「不回」（反例样本）。
                    // 例外：行上还留着另一侧的旧标记时把它一并放出来，
                    // 否则那个标记在页面上既看不见、也取消不掉（旧版本两侧都给按钮留下的数据）。
                    const showReply = !answered || item.markedLabel === 'should-reply'
                    const showSilent = answered || item.markedLabel === 'should-not-reply'
                    const textTip = item.text || ''
                    const timeTip = Number.isFinite(item.at) ? new Date(item.at).toLocaleString() : ''
                    const imageTip = item.image === undefined
                      ? ''
                      : `${item.image.count > 1 ? `共 ${item.image.count} 张，第一张：` : ''}${item.image.path}`
                    const noteBadge = (key, cls, text, tip) => withTip(h('span', {
                      key,
                      className: cls,
                      title: hasPrimitive('Tooltip') ? undefined : tip,
                    }, text), tip, { openOnClick: true })
                    return h('div', {
                      className: `qs-miss-row${item.bot === true ? ' qs-miss-bot' : ''}${answered ? ' qs-miss-answered' : ''}`,
                      key: item.id,
                    },
                    withTip(h('span', {
                      className: 'qs-miss-time',
                      title: hasPrimitive('Tooltip') ? undefined : (timeTip || undefined),
                    }, fmtAt(item.at)), timeTip, { openOnClick: true }),
                    h('span', { className: 'qs-miss-sender' }, item.sender || '某人'),
                    withTip(h('span', {
                      className: 'qs-miss-text',
                      title: hasPrimitive('Tooltip') ? undefined : (textTip || undefined),
                    }, item.text || '（空消息）'), textTip, { openOnClick: true }),
                    item.image === undefined
                      ? null
                      : withTip(h('span', {
                          className: 'qs-miss-file',
                          title: hasPrimitive('Tooltip') ? undefined : imageTip,
                        }, item.image.file), imageTip, { openOnClick: true }),
                    item.bot === true
                      ? [
                          noteBadge('bot', 'qs-miss-note', '机器人',
                            '机器人自己的发言：在列表里只作上下文，不能标注。'),
                          item.cold === true
                            ? noteBadge('cold', 'qs-miss-note qs-miss-cold', '冷场',
                                '这条是冷场触发的回复（自动补回 / 自己找话，或设置页「立即回复」）。'
                                  + '在列表里只作上下文，不能标注。')
                            : null,
                        ]
                      : item.answered === true
                        ? noteBadge('answered', 'qs-miss-note', '已回',
                            '这条当时放行了（agent 已经回应过）。可以标「不回」记成反例：回了但其实不该回。')
                        : item.source === 'history'
                          ? noteBadge('history', 'qs-miss-note', '重建',
                              '这条已经不在内存里了：标记时用聊天记录重建 system + prompt，不是当时逐字节的输入。')
                          : item.source === 'log'
                            ? noteBadge('log', 'qs-miss-note', '日志',
                                '来自语义日志：聊天记录落盘上线之前的判定，system + prompt 是当时逐字的。')
                            : null,
                    item.bot === true
                      ? null
                      : [
                          h(ActionButton, {
                            key: 'replay',
                            variant: 'outline',
                            size: 'sm',
                            title: replayById
                              ? '按这一条的输入重放一次（档位跟上面的选择走），保留思考；不写日志、不影响判定。'
                              : '后端还是旧版本，重载插件后这里才能用。',
                            disabled: replayBusy || !ready || !replayById,
                            onClick: () => replay(item.id),
                          }, replayBusy && replayRow === item.id ? '…' : '重放'),
                          // 「该回」：该回却没回（漏判）。只在没回过的行出现，再点一次取消。
                          showReply ? h(PressedPill, {
                            key: 'mark-reply',
                            active: item.markedLabel === 'should-reply',
                            disabled: markBusy === item.id,
                            title: answered
                              ? '这条还留着旧版本的「该回」标记；它已经回过，取消掉就行。'
                              : '该回却没回：存成漏判样本（含当时的 system + prompt）。再点一次取消。',
                            onClick: () => markMiss(
                              item.id,
                              item.markedLabel !== 'should-reply',
                              'should-reply',
                            ),
                          }, markBusy === item.id ? '…' : '该回') : null,
                          // 「不回」：回了但其实不该回（误判放行）。只在回过的行出现。
                          showSilent ? h(PressedPill, {
                            key: 'mark-silent',
                            active: item.markedLabel === 'should-not-reply',
                            disabled: markBusy === item.id,
                            title: '不该回却回了：存成反例样本（含当时的 system + prompt）。再点一次取消。',
                            onClick: () => markMiss(
                              item.id,
                              item.markedLabel !== 'should-not-reply',
                              'should-not-reply',
                            ),
                          }, markBusy === item.id ? '…' : '不回') : null,
                        ].filter((node) => node !== null)
                    )
                  })
                ),
            markError ? h('p', { className: 'qs-warn' }, markError) : null,
            missPath ? h('p', { className: 'qs-note qs-mono' }, `样本：${missPath}`) : null,
            missHistoryPath ? h('p', { className: 'qs-note qs-mono' }, `来源：${missHistoryPath}`) : null,
            missFromLog && missLogPath ? h('p', { className: 'qs-note qs-mono' }, `补历史：${missLogPath}`) : null
          ),
        ),

        ) : null,

        // ══════════════════════════════════════════════════════════════
        // 页签 4 · 权限与运行：谁能指挥它、它在哪跑
        // ══════════════════════════════════════════════════════════════
        view === 'runtime' ? h(react.Fragment, null,

        // ── 谁能用斜杠命令 ──
        h(GroupTitle, { title: '命令权限' }),
        h(Row, {
          stacked: true,
          title: '允许使用 / 的发送者 ID',
          desc: '群里任何人 @ 一下机器人再发 /new、/model 这类命令，就会直接改掉会话。'
            + '名单只放你信任的人：其他人的消息在进来之前会先去掉行首的 /，变成普通聊天。'
            + '一个都不勾 = 不限制。勾选立即生效（自动保存，不用点下方保存条）。'
            + '点「刷新最近发言」从本地聊天记录里取最近发言的 10 个人整份替换列表——'
            + '已勾选的人不会被替换掉；没发过言的人不会出现在记录里。',
          children: [
            h('div', {
              key: 'bar',
              style: { display: 'flex', alignItems: 'center', gap: '10px' },
            },
              h(ActionButton, {
                variant: 'outline',
                size: 'sm',
                disabled: senderBusy,
                onClick: refreshSenders,
              }, senderBusy ? '刷新中…' : '刷新最近发言'),
              h('span', { className: 'qs-desc' },
                `记录里 ${senderItems.length} 人 · 已勾选 ${slashIdsList.length} 人`),
            ),
            senderNote === null ? null : h('span', {
              key: 'note-refresh',
              className: senderNote.kind === 'error' ? 'qs-field-err' : 'qs-desc',
              style: { display: 'block', marginTop: '6px' },
            }, senderNote.text),
            slashSaveNote === null ? null : h('span', {
              key: 'note-save',
              className: slashSaveNote.kind === 'error' ? 'qs-field-err' : 'qs-desc',
              style: { display: 'block', marginTop: '6px' },
            }, slashSaveNote.text),
            h('div', {
              key: 'list',
              style: {
                height: '180px',
                overflowY: 'auto',
                border: '1px solid var(--qs-line, rgba(128,128,128,0.25))',
                borderRadius: '8px',
                padding: '4px 12px',
                marginTop: '8px',
              },
            },
              senderItems.length === 0
                ? h('div', { className: 'qs-empty' },
                  '记录里还没有人。点「刷新最近发言」从聊天记录里取最近发过言的人；名单留空 = 不限制。')
                : senderItems.map((row) => h('label', {
                  key: row.id,
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '6px 0',
                    borderBottom: '1px solid var(--qs-line, rgba(128,128,128,0.15))',
                    cursor: 'pointer',
                  },
                },
                  h('input', {
                    type: 'checkbox',
                    checked: row.checked,
                    disabled: slashSaveBusy,
                    onChange: () => toggleSlashSender(row.id),
                  }),
                  withTip(h('span', {
                    style: {
                      flex: 1,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                    title: hasPrimitive('Tooltip') ? undefined : row.id,
                  }, row.label), row.id, { openOnClick: true }),
                )),
            ),
            h('p', { className: 'qs-note', key: 'hint1' },
              '群聊里用的是「群成员 openid」，私聊用的是「用户 openid」，同一个人在这两处、不同群里都可能不一样——要放开就都填上。',
              '只去掉行首的 /（@ 标记之后的也算），正文中间的 /（网址、路径）不动。'
            ),
          ],
        }),

        // ── 机器人在哪跑 / 禁用什么工具 ──
        h(GroupTitle, { title: '机器人运行位置' }),
        h(Row, {
          stacked: true,
          title: '机器人工作区',
          star: true,
          desc: 'im-qqbot.cwd，只读展示。0.5.6 起官方 QQ 机器人插件设置页可以直接修改「Agent 工作目录」，套件不再代写宿主配置。'
            + (typeof guard.observedWorkspace === 'string' && guard.observedWorkspace !== ''
              ? `机器人当前实际在「${guard.observedWorkspace}」跑；改完目录要发 /new 开个新会话才会搬过去。`
              : '机器人这个进程还没建立过会话，所以还没有「实际在跑」的目录可对比。'),
          children: h(TextInput, {
            id: 'qs-workspace',
            wrapClass: 'qs-inputbox qs-readonly',
            value: typeof guard.workspace === 'string' ? guard.workspace : '',
            spellCheck: false,
            ariaLabel: '机器人工作区（只读）',
            readOnly: true,
            disabled: true,
          }),
        }),
        h(Row, {
          stacked: true,
          title: '额外受管目录',
          star: true,
          desc: '每行一个；机器人工作区本身会自动算进去，不用重复填。同样要 /new 后新会话才认。',
          children: h('textarea', {
            id: 'qs-extras',
            className: 'qs-textarea',
            value: extras,
            spellCheck: false,
            placeholder: state.guard?.defaultWorkspace ?? '',
            onChange: (event) => setExtras(event.target.value),
          }),
        }),
        h(Row, {
          stacked: true,
          title: '禁用的全局工具',
          star: true,
          desc: '每行一个。只能在会话创建时挂上，改完要 /new 对新会话才生效；preset 里的 web_search / web_fetch 管不到。',
          children: h('textarea', {
            id: 'qs-deny',
            className: 'qs-textarea qs-textarea-mono',
            value: deny,
            spellCheck: false,
            placeholder: 'qqbot_send_file\nworking_directory',
            onChange: (event) => setDeny(event.target.value),
          }),
        }),
        // 上一次「建会话」时 deny 的实际结果：restrict 对不认识的名字会抛错，
        // 以前只进服务端日志，页面上看起来像「已生效」。
        denyResult === null ? null : h('p', {
          className: denyFailed.length > 0 ? 'qs-field-err' : 'qs-note',
          style: { padding: '6px 0 0' },
        },
          `上次新建会话（${fmtAt(denyResult.at)}）：已生效 ${denyApplied.length} 个`,
          denyApplied.length > 0 ? `（${denyApplied.join('、')}）` : '',
          denyFailed.length === 0
            ? '。'
            : `；未生效 ${denyFailed.length} 个：${denyFailed.map((item) => `${item.tool}（${item.message}）`).join('；')}`,
        ),
        // 群聊是白名单：不在清单里的工具一律拒绝。和上面的黑名单成对，
        // 一个管「全局都别用」，一个管「群里只能用这些」。
        h(Row, {
          stacked: true,
          title: '群聊允许使用的工具',
          desc: [
            '每行一个，白名单——不在清单里的工具在群里一律拒绝（空 = 群里什么工具都不给）。',
            '跟状态联动的条目由保存自动维护、直接写进清单：图片模式为 agent 时写入 read_image 和 qqbot_describe_image，',
            '机器人资料组件启用时写入 qqbot_bot_profile；切走后自动移除，自己填的条目永远保留。',
            '想删自动条目先切走对应状态再保存。这次保存后立即生效，不用 /new；只影响群聊，私聊不受影响。',
          ].join(''),
          children: [
            h('textarea', {
              id: 'qs-allow',
              key: 'allow',
              className: 'qs-textarea qs-textarea-mono',
              value: allow,
              spellCheck: false,
              placeholder: 'web_search',
              onChange: (event) => setAllow(event.target.value),
            }),
            h('span', {
              key: 'effective',
              className: 'qs-desc',
              style: { display: 'block', marginTop: '4px' },
            }, `当前实际生效：${(Array.isArray(guard.groupTools) ? guard.groupTools : []).join('、') || '（空，群里什么工具都不给）'}`),
          ],
        }),
        // 星号说明跟着三行一起走：以前它在组尾、而三行在页面中段，用户要滚很远才对得上。
        h('p', { className: 'qs-note', style: { padding: '10px 0 0' } },
          '* 带星号的三项只在建会话时读一次：改完在 QQ 里发 /new 重开一个会话才会用上新设置，',
          '正在用的旧会话保持原样。没有星号的设置保存后立即生效。'
        ),

        // ── 群内状态（官方 bot_state / info，只读） ──
        h(GroupTitle, { title: '群内状态' }),
        h(Row, {
          stacked: true,
          title: '机器人在各群的状态',
          desc: '读官方 bot_state / info（每群 30 QPM）。只查最近聊过的几个群，手动刷新，一分钟一次。',
          children: [
            h('div', {
              key: 'bar',
              style: { display: 'flex', alignItems: 'center', gap: '10px' },
            },
              h(ActionButton, {
                variant: 'outline',
                size: 'sm',
                disabled: healthBusy,
                onClick: refreshHealth,
              }, healthBusy ? '刷新中…' : '刷新'),
              h('span', { className: 'qs-desc' },
                health?.at ? `上次成功：${fmtAt(health.at)}` : '还没查过'),
            ),
            healthNote === null ? null : h('span', {
              key: 'note',
              className: healthNote.kind === 'error' ? 'qs-field-err' : 'qs-desc',
              style: { display: 'block', marginTop: '6px' },
            }, healthNote.text),
            health?.error ? h('span', {
              key: 'err',
              className: 'qs-field-err',
              style: { display: 'block', marginTop: '6px' },
            }, `上次失败：${health.error}`) : null,
            ...(healthGroups.length === 0
              ? [h('div', { key: 'empty', className: 'qs-empty', style: { marginTop: '8px' } },
                health?.at ? '历史里还没有群消息，查不到群' : '点「刷新」查一次')]
              : healthGroups.map((row) => h('div', {
                key: row.id,
                style: {
                  marginTop: '10px',
                  paddingTop: '10px',
                  borderTop: '1px solid var(--qs-line, rgba(128,128,128,0.25))',
                },
              },
                h('div', { style: { fontWeight: 600 } },
                  `${row.name || '（未命名群）'}${row.members > 0 ? ` · ${row.members} 人` : ''}`),
                h('div', { className: 'qs-desc qs-mono', style: { display: 'block', marginTop: '2px' } }, row.id),
                h('div', { className: 'qs-desc', style: { display: 'block', marginTop: '4px' } },
                  `群消息：${recvLabel(row.recv)} · 主动消息：${row.proactive ? '允许' : '不允许'} ·`,
                  ` 身份：${row.role || '未知'} · 入群：${row.joinedAt || '—'}`),
                row.error ? h('span', {
                  className: 'qs-field-err',
                  style: { display: 'block', marginTop: '4px' },
                }, row.error) : null,
                ...(Array.isArray(row.warnings) ? row.warnings : []).map((code) => h('span', {
                  key: code,
                  className: 'qs-field-err',
                  style: { display: 'block', marginTop: '4px' },
                }, healthWarn(code))),
              ))),
          ],
        }),

        // ── 提示词改写（默认折叠；改的是语义/冷场/上下文/图片/拒绝语，跨页签，所以单独放） ──
        promptSection,

        // ── 诊断与状态：调试开关常显，状态明细收起来 ──
        h(Collapse, {
          title: '诊断与状态',
          note: '日志开关 · 运行状态 · 路径',
          badge: state.semanticHealth?.degraded === true ? '已降级' : '正常',
          tone: state.semanticHealth?.degraded === true ? 'warning' : 'neutral',
        },
          h(Row, {
            title: '调试日志',
            desc: [
              '把每条群消息的判断结果追加到 ',
              state.debugLogPath ?? 'debug.log',
              '。这个开关同时控制语义日志；日志放在插件自己的数据目录（见下方「路径」），单个超过 1MB 自动轮转。',
            ],
            control: h(Toggle, {
              checked: debug,
              onChange: setDebug,
              label: '调试日志',
              title: debug ? '已开启' : '已关闭',
            }),
          }),

          h('div', { className: 'qs-subsec' }, '模型与判断'),
          h('div', { className: 'qs-status' },
            h('span', { className: 'qs-status-key' }, '语义模型'),
            h('span', { className: 'qs-status-val qs-mono' },
              state.model === null || state.model === undefined || state.model === ''
                ? '未配置（语义判断不会回复）'
                : `${state.model}${state.modelSource === 'custom' ? '（手动指定）' : '（默认）'}`
            ),
            h('span', { className: 'qs-status-key' }, '语义判断次数'),
            h('span', { className: 'qs-status-val' },
              `${state.semanticCalls ?? 0} 次，失败 ${state.semanticFailures ?? 0} 次`
            ),
            h('span', { className: 'qs-status-key' }, '语义判定链路'),
            h('span', { className: 'qs-status-val' },
              state.semanticHealth?.degraded === true
                ? `已降级：连续 ${state.semanticHealth.failures} 次失败 —— ${state.semanticHealth.lastError || '未知错误'}（这段时间群消息一律不回复）`
                : '正常'
            ),
            h('span', { className: 'qs-status-key' }, '最近一次判断'),
            h('span', { className: 'qs-status-val' }, decisionLabel(state.lastDecision))
          ),

          // 这三行是「当前生效值」的快照：设置在上面各自的页签里，这里只回答「现在到底是什么」。
          h('div', { className: 'qs-subsec' }, '生效配置快照'),
          h('div', { className: 'qs-status' },
            h('span', { className: 'qs-status-key' }, '超时中断'),
            h('span', { className: 'qs-status-val' },
              state.timeout?.enabled === false
                ? '已关闭'
                : `群聊超过 ${Math.round((state.timeout?.ms ?? 15000) / 1000)} 秒中断（私聊不限）`
            ),
            h('span', { className: 'qs-status-key' }, '冷场主动发言'),
            h('span', { className: 'qs-status-val' },
              state.idle?.enabled !== true
                ? '已关闭'
                : `${IDLE_MODE_LABELS[state.idle?.mode] ?? '只接上'} · 安静 ${state.idle?.minutes ?? 10} 分钟`
                  + ` · 每天接 ${state.idle?.dailyLimit ?? 3} 次`
                  + (state.idle?.mode === 'recall' ? '' : ` · 找话题 ${state.idle?.chatDailyLimit ?? 2} 次/天`)
                  + ` · ${state.idle?.hoursStart ?? 9}:00–${state.idle?.hoursEnd ?? 24}:00`
            ),
            h('span', { className: 'qs-status-key' }, '群聊图片'),
            h('span', { className: 'qs-status-val' },
              state.image?.mode === 'agent'
                ? `${IMAGE_MODE_LABELS.agent}（间隔 ${state.image?.recall?.gapMinutes ?? 1} 分钟分批 · 每轮最多 ${state.image?.recall?.maxImages ?? 4} 张）`
                : IMAGE_MODE_LABELS[state.image?.mode] ?? '只留占位符'
            )
          ),

          h('div', { className: 'qs-subsec' }, '路径'),
          h('div', { className: 'qs-status' },
            h('span', { className: 'qs-status-key' }, '受管目录'),
            h('span', { className: 'qs-status-val qs-mono' }, (guard.managed ?? []).join('\n') || '（空）'),
            h('span', { className: 'qs-status-key' }, '运行期设置'),
            h('span', { className: 'qs-status-val qs-mono' }, state.settingsPath ?? ''),
            h('span', { className: 'qs-status-key' }, '调试日志'),
            h('span', { className: 'qs-status-val qs-mono' }, state.debugLogPath ?? ''),
            h('span', { className: 'qs-status-key' }, '语义日志'),
            h('span', { className: 'qs-status-val qs-mono' }, state.semanticLogPath ?? '')
          )
        ),

        ) : null,

        ),

        savebar
      )
    }

    return {
      name: 'qqbot-suite-client',
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          {
            name: 'settings.section',
            id: 'qqbot-suite',
            order: 8,
            label: 'QQ 机器人套件',
          },
          SettingsSection,
        ))
      },
    }
  },
})
