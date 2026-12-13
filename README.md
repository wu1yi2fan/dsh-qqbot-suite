# DSH QQBot Suite

> 为官方 QQ 机器人插件（`@tencent-connect/dsh-qqbot`）提供增强能力的套件。
>
> An add-on bundle for the official QQ bot plugin (`@tencent-connect/dsh-qqbot`): group chat
> gating, conversation context, image handling, tool restrictions and reply formatting, plus
> one settings page.

- 前置插件： `@tencent-connect/dsh-qqbot` 

- 环境要求：DeepSeek Harness >= 0.2.2-rc.1，Node.js >= 22

- 开发环境

    | 组件 | 版本 |
    |---|---|
    | DeepSeek Harness（dsh） | 0.2.2-rc.5 |
    | @tencent-connect/dsh-qqbot | 0.5.6 |
    | Node.js | 22 |

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/wu1yi2fan/dsh-qqbot-suite)

## 安装

### 前置步骤

安装 DeepSeek Harness 与官方 QQ 机器人插件（`@tencent-connect/dsh-qqbot`）。

### 从 npm 安装（推荐）

```bash
dsh plugin --profile web add dsh-qqbot-suite
```

### 从 GitHub 安装

在 DSH 插件页面，点击添加插件，将项目地址 https://github.com/wu1yi2fan/dsh-qqbot-suite 填入，点击安装。

也可以在终端里用命令安装：

```bash
dsh plugin --profile web add github:wu1yi2fan/dsh-qqbot-suite
```

> npm 与国内镜像同步有延迟，刚发布当天装不到时用上面的 GitHub 写法。

安装后重启 dsh，在「设置 → QQ 机器人套件」里配置即可。

## 插件说明

| 子插件 | 作用 |
|---|---|
| `qqbot-suite` | 套件本体：运行期配置、`/api/qqbot-suite/*` 路由、设置页 |
| `qqbot-suite-gate` | 群聊消息闸门：关键词 / 语义判断 / 全部放行 |
| `qqbot-suite-guard` | 命中工作区的 agent 禁用指定全局工具；群聊工具白名单可在设置页配置 |
| `qqbot-suite-self` | `qqbot_bot_profile` 工具：查机器人名字、id、分享链接、头像链接（**默认停用**，在插件页面启用） |

提供包括但不限于以下功能：

- **群聊消息闸门**：控制哪些消息会传给dsh进行回复。包括 @ / 引用 / 唤醒词 三种模式，都没命中时可以选择用调用模型做一次语义判断（「这句是不是在跟它说」），也可以全部放行；
- **群聊上下文增强**：收到消息时自动带上最近的对话，解决官方「群聊只在被 @ 时带前文、答完就清空」的限制；
- **媒体缓存上限**：给官方插件的图片缓存目录添加存储数量上限；
- **斜杠命令白名单**：控制谁可以使用 `/new` 等命令，其他人的消息先去掉行首的 `/`（官方 0.5.6 也有按人的命令开关 `access.commandMode`，语义是拒绝而非降级，见「兼容性」一节的取舍说明）；
- **处理超时自动中断**：回复时运行时间过长自动中断，避免坏人让bot干背圆周率之类无限消耗token的事情；
- **回复消息类型可选**：markdown（`msg_type=2`）在旧版 PC QQ 上只显示「暂不支持该消息类型」，这里可以选「自动 / 一律纯文本 / 一律 markdown」。自动档只在正文含代码块、表格、多条列表等明确结构时才用 markdown，其余发纯文本——判错方向的代价不对称，宁可少排版也别让消息直接看不见。

## 运行机制与注意事项

### qqbot-suite

套件本体的以下功能会读取或修改官方插件的配置、文件及运行状态：

* 媒体缓存数量限制：根据设置的数量上限，定期删除官方缓存目录 ~/.dsh-qqbot/media 中最旧的文件。
* Bot 工作区展示：设置页只读显示官方插件的 `im-qqbot.cwd` 配置值与运行期观测值；修改工作目录请用官方 0.5.6 设置页的「Agent 工作目录」，套件不再代写 cordis.patch.yml。
* 机器人资料与群状态查询：使用运行中的机器人实例调用官方接口。

### qqbot-suite-gate

群聊闸门插件在启动及执行语义判断时，需要定位官方插件的安装目录并读取宿主模块：

* 宿主模块定位：插件优先向 dsh 的 loader 查询当前加载的 profile 目录和官方插件状态（是否配置/禁用）；loader 缺席时按目录约定查找。主位置找不到时，会在同一 DSH_HOME 下的其他 profile 里扫描
* 宿主模块补丁：定位 qqbot-nodejs 与 dsh-qqbot 的入口文件。动态导入后，对 QQBot 和 SessionManager 进行 Patch，以获取机器人实例引用及会话句柄。

### qqbot-suite-guard

工具闸门在判断会话是否属于群聊时，会解析会话路径，并将会话关联到对应的工作区。解析成功后，dsh 会自动将该会话归入指定工作区。

### qqbot-suite-self

查询机器人资料时会读取官方插件保存的凭据：

* 机器人在线时：直接使用运行中的机器人实例所持有的凭据。
* 机器人离线时：尝试从以下位置读取凭据，并使用这些凭据调用官方接口查询相关信息：
    * 环境变量 QQBOT_APPID / QQBOT_SECRET
    * cordis.patch.yml 中 im-qqbot 配置段的 appId / appSecret


## 权限与数据边界

- **读凭据**：只有 `qqbot-suite-self` 会读机器人凭据。机器人在线时用运行中实例持有的凭据；离线时依次读环境变量 `QQBOT_APPID` / `QQBOT_SECRET`、`cordis.patch.yml` 里 `im-qqbot` 的 `appId` / `appSecret`。凭据只用于向腾讯官方接口查询机器人资料，不写盘、不进日志、不外传。
- **写文件**：设置与日志只写 `<DSH_HOME>/qqbot-suite/profiles/<profile>/`；媒体缓存上限只清理 `~/.dsh-qqbot/media` 内最旧的文件，不动其它目录。
- **进程内补丁**：闸门与冷场补话会 patch 上游 `@tencent-connect/dsh-qqbot` 的运行时对象，**不修改磁盘上的上游代码**，也不写宿主的配置文件。
- **联网**：除腾讯官方 QQ 接口和宿主的模型调用（走已配置的模型路由，不额外保存密钥）外不发起外部请求；无遥测、无统计上报。

## 兼容性

| 组件 | 实测版本 |
|---|---|
| DeepSeek Harness（dsh） | >= 0.2.2-rc.1 |
| @tencent-connect/dsh-qqbot | 0.5.6 |
| Node.js | 22 |

- 官方 `@tencent-connect/dsh-qqbot` 0.5.6 自身声明的适配范围是 DSH 0.2.0-rc.2；本套件要求 `dsh >= 0.2.2-rc.1`。其它版本组合未测试，遇到问题请先核对版本。
- `image.mode: agent` 需要 agent 有读图手段，二选一：挂 `@deepseek-ai/dsh-tool-fs` 提供 `read_image`（主模型直接看图）；或开启官方 0.5.6 设置页的「视觉理解」（`qqbot_describe_image`，走独立配置的视觉模型，输出描述文本）。缺任何一种时的表现：正文里有 `Image: <本地路径>`，但 agent 打不开它。**群聊放行清单由保存流程自动维护**：图片模式为 agent 时自动写入 `read_image` 与 `qqbot_describe_image`，机器人资料组件启用时写入 `qqbot_bot_profile`，条目直接显示在设置页清单里，切走对应状态后自动移除；私聊不受白名单限制。`placeholder` / `ignore` 档位下图片不落盘、正文没有路径，官方视觉理解在群里开了也无图可看。
- 冷场补话的回复按**主动消息**投递（消息来源对齐官方 `dsh-schedule` 的 scheduled 回合，官方 0.5.6 的回合归属会主动推送到群）；需要在 QQ 开放平台给机器人开通主动消息权限，否则补话在 agent 里说完了、群里看不见。
- 冷场补话与官方闲置回收的时序：官方 `sessionIdleTimeout` 默认 30 分钟回收会话，套件的冷却默认盖过它；也可以在官方设置里把 `sessionIdleTimeout` 设为 `0`（0.5.6 起支持关闭回收），冷场触发时按需重建会话。
- 冷场「先看图」例外段走宿主推荐的 `ctx.systemPrompt.section()`：注册一个 order 91 的 section，只在冷场那一轮返回文案、其余轮次返回空串；用户改写（「冷场 · 这一轮先看图」）在每次组装时套用。宿主缺少 `systemPrompt` 服务时该段不注入，启动日志会有一条 warn。
- 斜杠命令权限：官方 0.5.6 新增 `access.commandMode`（所有人／白名单／关闭，按发送者 OpenID 校验，配对码自助加白）。套件的「斜杠命令白名单」语义不同——它把非白名单成员的行首 `/` 去掉、让消息当普通文本处理（不拒绝、只降级）；两者可以只用其一，想用官方的按人拒绝/放行就直接配 `commandMode: allowlist`。
- `engines.dsh` 是声明性字段，宿主不据此做强制校验；不兼容版本通常能装上、装完才报错。

## 开发说明

本插件由Deepseek Harness进行开发调试，由 Codex 与 Workbuddy 协助开发。

## 特别感谢

陆氏弗莱格重症看护室的群友们

## License

[MIT](./LICENSE)
