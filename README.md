<p align="center">
  <img src="apps/desktop/build/icon.png" width="96" alt="Kaze">
</p>

<h1 align="center">Kaze 風</h1>

<p align="center">懂你的私人 Agent。它记住的一切，都是你笔记库里看得懂、改得了、带得走的 Markdown。</p>

<p align="center">
  <a href="https://github.com/willsshan/kaze/actions/workflows/ci.yml"><img src="https://github.com/willsshan/kaze/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%2011-c0673e" alt="macOS | Windows 11">
</p>

<p align="center"><b>中文</b> · <a href="#english">English</a></p>

![Kaze 记得以前聊过的事](docs/screenshots/chat.jpg)

## 为什么做 Kaze

大多数 AI 助手的「记忆」锁在别人的服务器里，你看不到它记了什么，也带不走。Kaze 反过来：

- **记忆就是普通的 Markdown 文件。** 放在你自己的文件夹里（可以是新建的，也可以是你已有的 Obsidian 库），用任何编辑器都能打开、修改。哪天不用 Kaze 了，笔记还在。
- **每一次写入都有记录，都能撤销。** Kaze 在自己的 `Kaze/` 目录里自由写；要改你的笔记，会先给你看改动，你同意了才写。
- **数据只在你的电脑上。** 对话、索引、用量都存在本地；只有对话时用到的片段会发给你选的模型服务。

## 功能

| | |
|---|---|
| **对话** | 流式回答、思考强度可调、按会话选模型；长对话自动整理成摘要，不会越聊越慢 |
| **看图** | 截图直接粘贴、拖进输入框或用「+」选图片。模型能看图就直接看；看不了的（比如 DeepSeek V4 Pro），自动请同一家能看图的模型（DeepSeek V4.1 Flash）先看一遍、把图里的字抄下来，主模型照着回答，不会对着看不见的图瞎编。群聊里也能发图 |
| **记忆** | 「关于我」「记忆」「每日近况」三层常驻记忆；聊完后台复盘，自动记下值得记的事 |
| **多个 Agent** | 比如「生活助理」「工作搭子」「写作伙伴」，侧栏顶部一键切换。各有各的名字、头像、人格、记忆、对话和定时任务，互相看不到对方的记忆；「关于我」大家共享，不用重新介绍自己。能导出成角色卡（.kaze 文件），在另一台电脑上导入 |
| **群聊** | 把几个 Agent 拉进一个群（比如「产品小组」：产品经理、设计师、工程师），@ 谁谁就接活，不 @ 就自动挑最合适的一个人回答。成员看得到彼此的发言，说完可以 @ 下一个接着做，一条消息最多接力几次由你定；群公告记下这个群定下的事 |
| **笔记库** | 全文检索你的笔记（中文分词）；读、写、改笔记，改动前先确认，全部进「改动记录」可撤销 |
| **全局搜索** | <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> 跨所有对话搜提问和回答，直接跳到那一条，上下翻看每一处命中 |
| **直接用你的电脑** | 不用装插件、不用配置：在任何对话里让 Kaze 找文件、看文件（包括 Word、PDF、Excel）、改文件、执行命令。改文件前先问你，改过的能撤销；存密码、密钥、浏览器数据的地方不碰 |
| **在文件夹里干活** | 选一个文件夹（比如代码项目），Kaze 能在里面看文件、改文件、执行命令；改过的文件逐个可撤销，项目里的 `AGENTS.md` 自动遵守 |
| **连服务器** | 用电脑本来就能登录的 SSH 钥匙或密码连服务器，让 Kaze 查问题、改配置。每台服务器分生产 / 测试，权限分只看 / 每步问我 / 替我审批（只有测试服务器）；删大量文件、关机重启、改防火墙和 SSH 设置、删数据库这类红线要输入服务器名才执行。输出里的密码先打码再给 AI 看，改文件先备份、能撤销，每一步都记进这台服务器的操作记录 |
| **审批方式** | 每次问我 / 替我审批 / 完全放行三档，每个对话单独选。「替我审批」下 Kaze 先替你判断：不危险的命令直接执行，删除文件、改系统设置、往网上发东西这类才问你 |
| **整理成笔记** | 一键把一次对话（比如排查线上 bug 的全过程）写成结构化的笔记存进笔记库，自动隐去密钥、链接相关笔记 |
| **技能** | 兼容 `SKILL.md` 格式；你纠正过的做法 Kaze 会写进技能，下次照着做 |
| **工具（MCP）** | 接入任意 MCP 服务，粘贴 README 里的配置就能用，调用前可以要求确认 |
| **提醒和定时任务** | 一句话设置：「每个工作日早上 9 点提醒我看日程」「每天 8 点帮我总结昨天的日记」 |
| **快速唤起** | 在任何应用里按 <kbd>⌥ Space</kbd> / <kbd>Alt+Space</kbd>，直接提问、记一笔或设提醒 |
| **多家模型** | DeepSeek、Kimi、通义千问、智谱 GLM、Claude、OpenAI、Gemini，也可以接任意 OpenAI / Anthropic 兼容的地址 |
| **用量** | 每次回答的 token、缓存命中和花费，按人民币或美元显示；用 DeepSeek 或 Kimi 时还能看到账户余额 |

![跨对话搜索](docs/screenshots/search.jpg)

![把一次排错对话整理成复盘笔记](docs/screenshots/note.jpg)

## 安装

到 [Releases](https://github.com/willsshan/kaze/releases) 下载最新版本：macOS（Apple 芯片）用 `.dmg`，Windows 用 `Kaze-Setup-….exe`。也可以按下面的步骤从源码运行。

想试还没发布的最新改动：在 [Actions](https://github.com/willsshan/kaze/actions/workflows/ci.yml) 里打开最近一次成功的构建，页面底部的 `kaze-macos-latest` / `kaze-windows-latest` 就是安装包。

装好以后 Kaze 会自己检查新版本（设置 →「关于与更新」）：Windows 在后台下载好，点一下就更新；macOS 下载好安装包后拖进「应用程序」替换。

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

发版：改 `apps/desktop/package.json` 里的 `version`，提交后打一个同名标签推上去（比如 `git tag v0.1.0 && git push origin v0.1.0`），CI 测过之后会自动发布到 Releases。

### 项目结构

```
packages/core      Kaze Core：Agent 运行时、记忆、笔记库、检索、工具、MCP、提醒，对外提供本地 HTTP 接口
  src/agent        对话运行时、工具、提示词、长对话压缩
  src/memory       常驻记忆、后台复盘、每日近况
  src/vault        笔记文件夹的读写、写入日志（可撤销）
  src/search       笔记和历史对话的全文检索（中文 n-gram + SQLite FTS5）
  src/llm          模型服务商和用量记账
apps/desktop       Electron 桌面端
  src/main         主进程：拉起 Core、托盘、全局快捷键、系统通知
  src/renderer     界面（React）
```

Core 跑在 Electron 的 utilityProcess 里，只监听 `127.0.0.1` 并要求令牌；数据存在 SQLite（Node 自带的 `node:sqlite`，不需要编译原生模块）。

### 数据放在哪里

| | macOS | Windows |
|---|---|---|
| 对话、索引、设置 | `~/Library/Application Support/Kaze` | `%APPDATA%\Kaze` |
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
- [ ] 群聊第二版：组长拆任务分给成员、头脑风暴、群定时任务
- [x] 在文件夹里干活（读写文件、执行命令）和审批方式
- [x] 不绑定文件夹也能直接用电脑（找文件、读写文件、执行命令）
- [x] 连服务器（SSH）：分级权限、红线确认、打码、备份和撤销、操作记录
- [ ] 执行命令时的系统级沙箱
- [x] 检查更新（Windows 一键更新）
- [ ] 安装包签名（macOS 自动替换）
- [ ] 在 IM 里和 Kaze 对话

## 许可

开源协议待定。

---

<a id="english"></a>

## English

**Kaze** (風, "wind") is a desktop personal agent whose memory is plain Markdown in a folder you own, a new one or your existing Obsidian vault. Every write is journaled and can be undone, edits to your own notes need your approval, and everything except the snippets sent to your chosen model stays on your machine.

It includes chat with adjustable reasoning, a Codex-style "work in a folder" mode (read/edit files, run commands, per-file undo) with three approval modes, layered long-term memory with background review, full-text search over your notes and past chats (⌘K / Ctrl+K), one-click "turn this chat into a note", `SKILL.md` skills, MCP tools, reminders and scheduled tasks, a global quick-summon window, and support for DeepSeek, Kimi, Qwen, GLM, Claude, OpenAI, Gemini and any OpenAI/Anthropic-compatible endpoint.

Runs on macOS and Windows 11. To run from source: Node.js 22+, then `npm install && npm run dev`. The UI is currently in Chinese.
