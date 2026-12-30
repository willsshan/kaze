<p align="center">
  <img src="apps/desktop/build/icon.png" width="96" alt="Kaze">
</p>

<h1 align="center">Kaze 風</h1>

<p align="center">懂你的桌面 Agent：一次对话里，它能看生产服务器的日志、改本地代码、先试跑再动数据库，也能操作你的浏览器和桌面应用。它记住的一切，都是你自己的 Markdown 文件。</p>

<p align="center">
  <a href="https://github.com/willsshan/kaze/actions/workflows/ci.yml"><img src="https://github.com/willsshan/kaze/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%2011-c0673e" alt="macOS | Windows 11">
</p>

<p align="center"><a href="README.md">English</a> · <b>中文</b></p>

![Kaze 在同一次对话里看生产 nginx 日志、对照并修改本地代码](docs/screenshots/chat.png)

> 界面目前只有中文。截图使用 Kaze 的「棱镜（Prism）」主题，界面为深色模式。

## 为什么做 Kaze

- **一次对话，本地代码和线上系统一起看。** 在项目会话里用 `@` 选中服务器或数据库，Kaze 就能在同一轮里拉生产环境的错误日志、读本地对应的源码、直接改本地的修复。不用把日志粘进对话，也不用切工具。
- **碰生产有护栏。** 服务器和数据库分生产 / 测试；查询放在只读事务里；改数据先试跑，告诉你会动哪几行；红线操作要你亲手输入连接名；密码先打码再给模型看；服务器文件改前先备份；每一步都写进本机的操作记录。
- **记忆就是你自己文件夹里的 Markdown。** 放在你拥有的文件夹里（新建一个，或者用已有的 Obsidian 库），任何编辑器都能打开。哪天不用 Kaze 了，笔记还在。
- **数据在你自己电脑上。** 对话、索引、记忆和用量都存在本地；只有对话用到的片段会发给你选的模型服务。

## 场景

### 1. 一边看生产日志，一边对照本地代码查 502

> 「订单接口下午 3 点开始偶发 502，帮我看看生产服务器上的 nginx error.log，再对照本地代码找找原因。」

顶部截图里，Kaze 在生产服务器 `prod-api` 上执行一条只读命令，读到几条 `upstream prematurely closed connection`，再打开本地 `orders-api` 文件夹里的 `deploy/nginx.conf` 和 `src/server.ts`，发现 Node 默认的 keep-alive 超时（5 秒）比 Nginx 的 `keepalive_timeout 60s` 短，就地改了 `src/server.ts`，改动可以当场查看或撤销。

- **用电脑本来就能登录的 SSH 钥匙或密码连服务器。** 加一次，项目对话里也能通过 `@` 或输入框下的资源按钮选它。在服务器对话里照样能用本机文件：确认后把数据库备份、安装包传到服务器（放上去之前会核对和原文件一致），或把服务器上的文件下载到电脑的「下载」文件夹。
- **每台服务器有环境和权限档位。** 生产或测试；只看、每步问我、替我审批（只有测试服务器能选）。「替我审批」下不危险的命令直接跑，危险的照样问你。
- **红线操作必须输入服务器名。** 删大量文件、关机重启、改防火墙和 SSH 设置、删数据库、直接运行下载的脚本，都会停下来等你输入服务器名。
- **输出先打码，改前先备份，只认指纹。** 命令输出里的密码、密钥、Token 先打码再给模型看；改服务器文件前备份到 `~/.kaze-backup/`，改完能撤销；每条命令和完整输出都进这台服务器的操作记录，存在你自己的电脑上。只连添加时核对过的身份指纹，指纹变了就不连；钥匙转发和端口转发是关掉的，AI 没法借这台服务器去碰别的机器。

![服务器连接：环境、权限档位与安全规则](docs/screenshots/servers.png)

### 2. 看清会动哪些行，再改数据

> 「订单库里有一批已经支付成功、状态却还停在 pending 的订单，帮我查一下并把状态改对。」

Kaze 先在只读事务里查出 12 笔，再给出关联支付记录表的 `UPDATE`。批准之前什么都不会写，确认框里写着：

- **会改几行**：来自已经回滚的试跑。
- **做什么、会影响什么、为什么改**：以 SQL 本身为准。
- **会改到的行改之前的样子**：先抽查，再提交。
- **行数对不上就不提交**：正式执行时行数和试跑对不上，Kaze 不会提交。

数据库支持 MySQL、PostgreSQL，以及「连接管理 → 数据库与中间件」里的 Redis 和 Kafka 连接，直连或经过已添加的服务器连都行。没条件的删改、删表、改表结构这类红线要输入数据库名。生产库不能选「替我审批」。结果里的密码先打码，每条 SQL 都记进操作记录；也可以先选一个数据库再开对话，给它单独设权限。

![数据库改动审批：试跑后的行数、影响说明和改之前的样本行](docs/screenshots/db-approval.png)

### 3. 在项目文件夹里，从想法做到合并 PR

选一个文件夹，Kaze 就能读写文件、执行命令，自动遵守项目里的 `AGENTS.md`（还有 `.claude/rules`、`.cursor/rules` 和子目录的 `AGENTS.md`）。整个过程在一个对话里完成：

- **先规划。** `Shift+Tab` 切到规划模式后，写文件和命令工具被锁定，Kaze 只做只读调研，用选择题问你关键方案，你确认后一键「按此方案开始执行」。
- **精确引用代码。** 输入 `@` 模糊搜索项目文件，插入 `@src/orders/export.ts:40-80` 这样的行段引用。
- **不切分支也能隔离干活。** 新开一个 Worktree 会话，Kaze 在独立目录和分支里改；同一个 Worktree 下可以开多个对话。
- **交付前自己验。** Kaze 用受管的后台进程起开发服务，用浏览器工具打开页面把改动点一遍，改完文件后检查 TypeScript 语义诊断。只读子 Agent（`explore` / `review`）在隔离上下文里调研或审查，不占满主对话。
- **改动可审可退。** Diff 有单文件 `+N −M`、行内词级高亮和左右分栏；每个改过的文件都能撤销，任意一轮能回滚（文件恢复、问题填回输入框）或从此处分叉。
- **提交、推送、提 PR、看 CI。** Git 面板能拉取、勾选文件提交、按改动起草提交信息、推送并创建 PR / MR。GitHub 和 GitLab 都支持：标题栏显示 PR 和 CI 状态；Kaze 能读失败的 CI 日志、按行号看 Review 评论并回复或直接改，也能用 Squash / Merge / Rebase 合并。
- **按项目挂 Hooks。** `.kaze/hooks.json` 可以配 `postEdit` 自动格式化，以及 `preStop` 交付前检查不通过不放行。
- **命令有沙箱。** macOS（Seatbelt）和 Linux（Bubblewrap）上可以限制命令只往项目文件夹和临时缓存里写、屏蔽敏感目录；沙箱里的常规测试 / 构建命令在「替我审批」下直接放行。

### 4. 让 Kaze 操作你的浏览器和桌面应用

> 「打开测试环境后台，把上周的订单导出一下，看看新加的日期筛选能不能用。」
>
> 「把本周周报写进备忘录。」

- **浏览器（Browser Use）。** 复用本机已装的 Chrome / Edge / Brave / Chromium（通过 CDP，不内置浏览器）。Kaze 读带 `[e1]` 引用的无障碍快照、提取正文、截屏（给能看图的模型看，看不了的由能看图的模型转述），单步或多步批量操作。默认用完全隔离的资料目录，不碰个人浏览器数据；需要登录的页面可以连已有 CDP 端口，或在可见窗口里登录一次。密码、支付、提交、删除、执行脚本这类敏感操作强制确认。
- **电脑控制（Computer Use）。** 看屏幕截图、点击、拖动、滚动、输入文字、按键、切换窗口，任何有视觉和工具调用能力的模型（DeepSeek、GPT、Claude 等）都能用。两种后端：内置原生驱动（macOS / Windows，无需额外安装），或 DSH MCP（`dsh --profile cua-mcp`）。网页任务仍优先用浏览器工具，文件任务优先用文件工具。输入文字和按键是敏感操作，即使「替我审批」也会询问，并把要输入的内容原样给你看。

![电脑控制审批：在备忘录里输入周报前先确认](docs/screenshots/computer.png)

### 5. 记得住、写下来、找得到

Kaze 有三层常驻记忆：「关于我」「记忆」「每日近况」。聊完后台复盘，把值得记的写下来。记忆页能看到每个文件里记了什么、占多少上下文、最近的改动，并一键撤销。

- **记忆是可以直接改的 Markdown。** 就是笔记文件夹子目录里的普通 `.md` 文件，在应用里或任何编辑器里都能改，保存后从下一次对话开始生效。新对话也能选「不带记忆」。
- **一键把对话整理成笔记。** 在 `⋯` 菜单里点「整理成笔记」，Kaze 把这次对话写成结构化笔记：选类型（排错复盘、操作步骤、方案决策、知识总结）、加标签、预览或编辑草稿，再存进笔记库的文件夹。先隐去密钥，再链接相关笔记。
- **跨对话全局搜索。** <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> 搜索所有对话里的提问和回答（可按全部 / 我的提问 / Agent 的回答、时间筛选），按对话分组，直接跳到那一条，上下翻看每处命中。
- **笔记库。** 全文检索笔记（支持中文分词），读、写、改笔记；改笔记前先确认，全部进「改动记录」可撤销。

![记忆页：Markdown 记忆文件和后台复盘记录](docs/screenshots/memory.png)

![把一次排错对话整理成复盘笔记](docs/screenshots/note.png)

![跨对话搜索](docs/screenshots/search.png)

### 6. 每个领域一个 Agent，或者一个群组一起干活

- **多个 Agent。** 生活助理、工作搭子、写作伙伴：各有名字、头像、人格、记忆、对话和定时任务，互相看不到对方的记忆；「关于我」大家共享，只介绍自己一次。能导出成角色卡（`.kaze` 文件），在另一台电脑上导入。
- **群聊。** 把几个 Agent 拉进一个群，@ 谁谁就接活，不 @ 就自动挑最合适的。切到「组长拆任务」：组长只读规划步骤和验收标准，成员在隔离上下文里执行（最多 8 步 DAG，互不依赖的并行；干净仓库里并行步骤各用独立 Worktree），独立只读验收人逐项核查、不通过打回返工，最后组长汇总交付。内置一个 5 个角色的「代码团队」。

## 更多功能

| | |
|---|---|
| **看图** | 截图直接粘贴、拖进输入框或用「+」选图片。能看图的模型直接看；看不了的（比如 DeepSeek V4 Pro）先请同一家能看图的模型（DeepSeek V4.1 Flash）把图描述出来，主模型照着回答，不对着看不见的图瞎编。群聊里也能发图 |
| **富交互预览** | 在对话中直接渲染交互式图表、数据看板、流程图、对比表与页面原型（`render_html`）。在本机独立严格 CSP 沙箱里离线运行，自动同步 Kaze 的主题与深浅色，支持自动高度、源码查看、复制、导出 `.html` 和放大全屏 |
| **一键导入 DSH 会话** | 自动扫描本机 DeepSeek Harness（`~/.dsh/sessions` 或 `$DSH_HOME`），原生支持 `.jsonl` 与拼接 Zstandard 压缩的 `.jsonl.zstd`（v0～v4）。一键全部导入或按条勾选，自动去重、保留思考过程与原项目文件夹绑定，导入后立即支持全局搜索和直接续聊 |
| **技能** | 兼容 `SKILL.md` 格式（支持多行 YAML frontmatter 和 `skills/` 目录导入）；内置改编自 `affaan-m/ECC` 的开发、安全与运维技能；你纠正过的做法，Kaze 可以写进技能，下次照着做 |
| **工具（MCP）** | 接入任意 MCP 服务，粘贴 README 里的配置就能用，调用前可以要求确认 |
| **提醒和定时任务** | 一句话设置：「每个工作日早上 9 点提醒我看日程」「每天 8 点帮我总结昨天的日记」。定时任务被拦下的操作可以批准一次，下次照做 |
| **待办** | 用周历或月历安排日期，拖动改期，按分组、标题和子任务搜索。支持到点提醒、重复、重要标记、拖动排序和完成记录。以 Obsidian Tasks 格式保存在笔记文件夹的 `Kaze/待办/` 里，也可以在对话里说「记个待办」 |
| **快速唤起** | 在任何应用里按 <kbd>⌥ Space</kbd> / <kbd>Alt+Space</kbd>，直接提问、记一笔或设提醒 |
| **直接用你的电脑** | 不用选文件夹、不用配置：让 Kaze 找文件、看文件（包括 Word、PDF、Excel）、改文件、执行命令。改文件前先问你，改过的能撤销；存密码、密钥、浏览器数据的地方不碰 |
| **审批方式** | 每次问我 / 替我审批 / 完全放行三档，每个对话单独选。「替我审批」下 Kaze 先替你判断：不危险的命令直接执行，删除文件、改系统设置、往网上发东西这类才问你 |
| **多家模型** | DeepSeek、Kimi、通义千问、智谱 GLM、Claude、OpenAI、Gemini，也可以接任意 OpenAI / Anthropic 兼容的地址。每个对话可选模型，思考强度跟随模型真实支持的能力 |
| **用量** | 每次回答的 token、缓存命中和花费，按人民币或美元显示；用 DeepSeek 或 Kimi 时还能看到账户余额 |

## 安装

到 [Releases](https://github.com/willsshan/kaze/releases) 下载最新版本：macOS（Apple 芯片）用 `.dmg`，Windows 用 `Kaze-Setup-….exe`。也可以按下面的步骤从源码运行。

装好以后 Kaze 会自己检查新版本（设置 →「关于与更新」）：Windows 在后台下载好，点一下就更新；macOS 下载好安装包后拖进「应用程序」替换。更新后第一次打开会告诉你这次更新了什么，全部记录见 [CHANGELOG.md](CHANGELOG.md)。

安装包还没有签名：macOS 第一次打开时在「系统设置 → 隐私与安全性」里点「仍要打开」；Windows 出现「Windows 已保护你的电脑」时点「更多信息 → 仍要运行」。

## 从源码运行

需要 [Node.js](https://nodejs.org) 22 或更新的版本。

```bash
git clone https://github.com/willsshan/kaze.git
cd kaze
npm install
npm run dev
```

第一次打开会引导你连接一家模型服务（填 API Key）、选择笔记文件夹。API Key 用系统钥匙串加密后只保存在本机。

开发时也可以把 Key 写进项目根目录的 `.env`（参考 `.env.example`），这个文件不会被提交。

## 开发

```bash
npm test                              # 全部测试
npm run typecheck                     # 核心的类型检查
npm run typecheck -w @kaze/desktop    # 桌面端的类型检查
npm run dist -w @kaze/desktop         # 打 macOS 安装包（.dmg）
npm run dist:win -w @kaze/desktop     # 打 Windows 安装包（.exe），在 Mac 上也能打
npm run smoke -w @kaze/desktop        # 真机测试：把打好的包装上、打开一次，确认 Core 和界面都能起来
```

每次推送，CI 会在 macOS 和 Windows 上各跑一遍类型检查、测试和打包，再把安装包真的装上打开一次（Windows 上还会装到带中文的目录里试一遍）。

发版：改 `apps/desktop/package.json` 里的 `version`，在 `CHANGELOG.md` 最上面写这个版本的更新内容（Kaze 更新后会弹出来给用户看），提交后打一个同名标签推上去（比如 `git tag v0.1.0 && git push origin v0.1.0`）。CI 先建一个草稿版本，两个平台测过的安装包传进去，都齐了再正式发布到 Releases。

### 项目结构

```
packages/core      Kaze Core：Agent 运行时、记忆、笔记库、检索、工具、MCP、提醒，对外提供本地 HTTP 接口
  src/agent        对话运行时、工具、提示词、长对话压缩
  src/memory       常驻记忆、后台复盘、每日近况
  src/vault        笔记文件夹的读写、写入日志（可撤销）
  src/search       笔记和历史对话的全文检索（中文 n-gram + SQLite FTS5）
  src/llm          模型服务商和用量记账
  src/ssh          连服务器：命令分级、打码、操作记录
  src/databases    连数据库：SQL 分级、只读执行、试跑、操作记录
  src/vision       替看不了图的模型看图
  src/computer     电脑控制：原生驱动和 MCP 后端
apps/desktop       Electron 桌面端
  src/main         主进程：拉起 Core、托盘、全局快捷键、系统通知
  src/renderer     界面（React）
```

Core 跑在 Electron 的 utilityProcess 里，只监听 `127.0.0.1` 并要求令牌；数据存在 SQLite（Node 自带的 `node:sqlite`，不需要编译原生模块）。

### 数据放在哪里

| | macOS | Windows |
|---|---|---|
| 对话、索引、设置、连接操作记录 | `~/Library/Application Support/Kaze` | `%APPDATA%\Kaze` |
| 记忆和笔记 | 你选的笔记文件夹（默认 `~/Kaze`） | 你选的笔记文件夹（默认 `%USERPROFILE%\Kaze`） |

## 路线图

- [x] 对话、记忆、笔记库、改动记录
- [x] 技能、MCP、提醒和定时任务、快速唤起
- [x] 全局搜索、整理成笔记
- [x] macOS 和 Windows 11
- [ ] 全局搜索里同时搜笔记
- [x] 多个 Agent（各自的人格、记忆、对话和定时任务）
- [x] 角色卡：把一个 Agent 导出成文件，在另一台电脑上导入
- [x] 群聊：几个 Agent 一起干活（@ 点名、自动挑人、接力、群公告）
- [x] 群聊编排：组长只读拆任务、子上下文隔离执行、独立验收与返工闭环
- [ ] 群聊第二版其余能力：头脑风暴、群定时任务
- [x] 在文件夹里干活（读写文件、执行命令）和审批方式
- [x] 不绑定文件夹也能直接用电脑（找文件、读写文件、执行命令）
- [x] 连服务器（SSH）：分级权限、红线确认、打码、备份和撤销、操作记录
- [x] 连数据库（MySQL、PostgreSQL）：只读查询、改前试跑、红线确认、打码、操作记录
- [x] 连接 Redis 和 Kafka
- [x] 浏览器（Browser Use）和电脑控制（Computer Use）
- [x] 看图：粘贴、拖入截图，看不了图的模型由能看图的模型转述
- [x] 待办：分组、到期提醒、子任务、重复，存在笔记文件夹里
- [x] 执行命令时的系统级沙箱（macOS Seatbelt、Linux Bubblewrap）
- [x] 检查更新（Windows 一键更新）
- [ ] 安装包签名（macOS 自动替换）
- [ ] 在 IM 里和 Kaze 对话
- [ ] 英文界面

## 许可

Kaze 以 [MIT License](LICENSE) 开源 © Jayton (willsshan)。

内置技能库改编自 [affaan-m/ECC](https://github.com/affaan-m/ECC)（MIT），完整声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
