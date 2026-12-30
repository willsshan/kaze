<p align="center">
  <img src="apps/desktop/build/icon.png" width="96" alt="Kaze">
</p>

<h1 align="center">Kaze 風</h1>

<p align="center">A desktop agent for your own computer: one conversation can read a production server's logs, edit the local code, check which database rows a change will touch, and operate your browser and desktop. What it remembers stays in Markdown files you own.</p>

<p align="center">
  <a href="https://github.com/willsshan/kaze/actions/workflows/ci.yml"><img src="https://github.com/willsshan/kaze/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%2011-c0673e" alt="macOS | Windows 11">
</p>

<p align="center"><b>English</b> · <a href="README.zh-CN.md">中文</a></p>

![Kaze reads a production nginx log and the local source code in one chat](docs/screenshots/chat.png)

> The interface is currently in Chinese only. The screenshots show the Chinese UI in Kaze's Prism (棱镜) theme.

## Why Kaze

- **One chat, local code and live systems.** In a project conversation you can `@` a server or a database, and Kaze pulls the production error log, reads the local source file it runs, and edits the local fix in the same turn. No copying logs into the chat window, no switching tools.
- **Production work has guardrails.** Servers and databases are marked production or test. Queries run in read-only transactions, database changes are dry-run first and show you exactly which rows will change, and red-line actions wait for you to type the connection's name. Secrets are masked before the model sees them, server files are backed up before edits, and every step is written to a local activity log.
- **Memory is plain Markdown in your folder.** It lives in a folder you own (a new one, or your existing Obsidian vault) and opens in any editor. If you stop using Kaze, your notes stay.
- **Your data stays on your computer.** Chats, indexes, memory and usage are stored locally. Only the snippets a conversation needs are sent to the model provider you choose.

## Scenarios

### 1. Debug a 502 with the production log and the local code side by side

> "The orders API started returning intermittent 502s around 3pm. Check nginx error.log on production and compare it with the local code."

In the screenshot at the top, Kaze runs one read-only command on the production server `prod-api`, reads the `upstream prematurely closed connection` entries, opens `deploy/nginx.conf` and `src/server.ts` in the local `orders-api` folder, finds that Node's default keep-alive timeout (5 s) is shorter than Nginx's `keepalive_timeout 60s`, and patches `src/server.ts` with a change you can review or undo on the spot.

- **Servers connect with the SSH keys or passwords your computer already uses.** Add a server once and it is available in project chats too, through `@` or the resource buttons under the input box. In a server-tied conversation Kaze can still use local files: upload a database dump or install package to the server after you confirm (it checks the upload matches the original before placing it), or download a server file to your Downloads folder.
- **Each server has an environment and a permission level.** Production or test; read-only, ask every step, or approve for me (test servers only). With "approve for me" harmless commands run and dangerous ones still ask.
- **Red lines require typing the server's name.** Deleting many files, rebooting, changing the firewall or SSH settings, dropping databases, or running a downloaded script directly all stop and wait for you to type it.
- **Masked output, backups, fingerprint pinning.** Passwords, keys and tokens in command output are masked before the model sees them. A server file is backed up to `~/.kaze-backup/` before Kaze edits it, and the edit can be undone. Every command and its full output goes to that server's activity log, stored on your computer. Kaze only connects to the host fingerprint it verified when you added the server, and key and port forwarding are turned off so it can't use the server to reach other machines.

![Server connections with environments, permission levels and safety rules](docs/screenshots/servers.png)

### 2. Change data only after seeing which rows will change

> "A batch of paid orders is stuck in `pending`. Find them and fix the status."

Kaze queries in a read-only transaction, finds the 12 matching orders, and proposes an `UPDATE` that joins the payment events table. Nothing is written until you approve, and the approval shows:

- **How many rows will change**, from a dry run that has already been rolled back.
- **What the statement does, what it affects, and why** Kaze thinks the change is needed, with the SQL itself as the source of truth.
- **A sample of the rows as they look now**, so you can check the selection before committing.
- **A hard stop if the numbers disagree:** if the row count at execution time no longer matches the dry run, Kaze does not commit.

Databases can be MySQL, PostgreSQL, Redis or Kafka connections in **Connections → Databases & middleware**, reachable directly or through a server you already added. Red-line statements such as updates or deletes without a condition, dropping tables, or schema changes require typing the database's name. Production databases can't be put on "approve for me". Passwords in results are masked, every statement is logged, and you can open a conversation tied to one database with its own permission.

![Approving a database change after a dry run, with row count and sample rows](docs/screenshots/db-approval.png)

### 3. Take a feature from idea to merged PR inside a project folder

Pick a folder and Kaze can read and edit files, run commands, and follow the project's `AGENTS.md` (plus `.claude/rules`, `.cursor/rules` and nested `AGENTS.md` files). The loop stays in one conversation:

- **Plan first.** Switch to plan mode (`Shift+Tab`) and Kaze is locked to read-only tools: it explores the code, asks you multiple-choice questions about the design, then executes the agreed plan on one click.
- **Point at exact code.** Type `@` to fuzzy-search project files and insert references like `@src/orders/export.ts:40-80`.
- **Work on a branch without leaving your checkout.** Start a worktree session and Kaze works in an isolated directory and branch; one worktree can hold several conversations.
- **Verify before handing back.** Kaze starts the dev server as a managed background process, opens the page with Browser Use to click through the change, and checks TypeScript diagnostics after edits. Read-only subagents (`explore` / `review`) can investigate or review in separate contexts without filling the main chat.
- **Review and undo.** Changes show up as a diff with per-file `+N −M` counts, word-level highlights and a split view. Any changed file can be undone, and any turn can be rewound (files restored, question put back in the input box) or forked into a parallel conversation.
- **Commit, push, open the PR and watch CI.** The Git panel pulls, stages selected files, drafts a commit message from the diff, pushes and creates a PR or MR. On GitHub and GitLab, the title bar shows the PR and CI status; Kaze can read failing CI logs, open review comments at their line coordinates, reply or push a fix, and merge with squash, merge or rebase.
- **Hooks for your workflow.** `.kaze/hooks.json` can run a formatter after edits (`postEdit`) and block a stop until checks pass (`preStop`).
- **Sandboxed commands.** On macOS (Seatbelt) and Linux (Bubblewrap), command writes can be confined to the project folder and temp cache with sensitive directories blocked, and routine test or build commands inside the sandbox run without an extra approval in "approve for me" mode.

### 4. Let Kaze drive your browser and your desktop apps

> "Open the staging admin page, export last week's orders, and tell me whether the new date filter works."
>
> "Put this week's report into the Notes app."

- **Browser Use** reuses the Chrome, Edge, Brave or Chromium you already have via CDP (no bundled browser). Kaze reads compact accessibility snapshots with `[e1]` references, extracts page text, takes screenshots (shown to vision models, or transcribed by a vision-capable model for ones that can't see), and runs single or batched actions. It works in an isolated profile that doesn't touch your personal browser data, or attaches to an existing CDP port for pages that need your login. Passwords, payments, submissions, deletions and script execution always ask for confirmation first.
- **Computer Use** operates desktop GUI apps: screenshots, clicks, drags, scrolling, typing, key presses and window switching, with any model that has vision and tool calling (DeepSeek, GPT, Claude, etc.). Two backends: a built-in native driver for macOS and Windows with nothing extra to install, or DSH MCP (`dsh --profile cua-mcp`). Web tasks still prefer the CDP browser tools and file tasks prefer the file tools. Typing and key presses are sensitive: they always ask, even in auto-approval mode, and show the exact text before it is sent.

![Approving Computer Use typing a weekly report into the Notes app](docs/screenshots/computer.png)

### 5. An assistant that remembers, writes it down, and finds it again

Kaze has three always-on memory layers: **About me**, **Memory** and **Daily notes**. After a chat, a background review writes down what is worth keeping. The memory viewer shows what is in each file, how much context it takes, and recent changes with one-click undo.

- **Memory is editable Markdown.** Everything is ordinary `.md` files in a subfolder of your notes folder; you can edit them in the app or in any editor, and changes take effect from the next conversation. A new chat can also be started with "no memory".
- **One click turns a chat into a note.** From the `⋯` menu, Kaze writes up the conversation as a structured note: pick a kind (troubleshooting write-up, how-to, design decision, learning summary), add tags, preview or edit the draft, and save it to a folder in your vault. Secrets are redacted first and related notes are linked.
- **Global search across chats.** <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> searches questions and answers in every conversation (filter by All / My questions / Agent answers, and by time), groups hits by conversation, jumps straight to the message, and steps through each match.
- **Notes library.** Full-text search in your notes (with Chinese word segmentation), reading, writing and editing. Edits to your notes ask first and go into the change log, where they can be undone.

![Memory viewer showing Markdown memory files and recent background-review changes](docs/screenshots/memory.png)

![Turning a debugging session into a troubleshooting note](docs/screenshots/note.png)

![Global search across conversations](docs/screenshots/search.png)

### 6. One agent for each part of your life, or a whole team in one group

- **Multiple agents.** A life assistant, a work buddy, a writing partner. Each has its own name, avatar, persona, memory, chats and scheduled tasks, and can't see the others' memory. "About me" is shared, so you introduce yourself once. Export an agent as a character card (`.kaze` file) and import it on another computer.
- **Group chat.** Put several agents in a group and `@mention` who should take a task, or let Kaze pick the best fit. Switch to **Lead orchestration** and the lead plans read-only into steps with acceptance criteria, workers execute in isolated contexts (up to 8 steps as a DAG, in parallel when they are independent, with their own Git worktrees for parallel steps in a clean repo), an independent read-only reviewer checks each step and sends it back for rework if needed, and the lead summarizes the delivery. A code team with five ready-made roles is included.

## More features

| | |
|---|---|
| **Images** | Paste a screenshot, drag an image into the input box, or pick one with "+". Vision-capable models look at it directly; for models that can't (such as DeepSeek V4 Pro), a vision model from the same provider (DeepSeek V4.1 Flash) describes the image first so the main model answers from that instead of guessing. Works in group chats too |
| **Rich HTML & charts** | Renders interactive charts, dashboards, diagrams, tables and prototypes inline in chat (`render_html`). Runs offline in a strict sandboxed iframe with its own CSP, follows Kaze's themes and light/dark mode, auto-sizes, and supports source view, copy, `.html` export and fullscreen |
| **One-click DSH session import** | Scans local DeepSeek Harness sessions (`~/.dsh/sessions` or `$DSH_HOME`), decodes `.jsonl` and multi-frame Zstandard `.jsonl.zstd` logs (v0–v4). Import all or pick individually, with deduplication, preserved reasoning and folder binding, instant full-text search and continuation |
| **Skills** | Compatible with the `SKILL.md` format (including multi-line YAML frontmatter and `skills/` repo imports). Includes engineering, security and ops presets adapted from `affaan-m/ECC`; when you correct how something should be done, Kaze can write it into a skill and follow it next time |
| **Tools (MCP)** | Connect any MCP server by pasting the config from its README; tools can be set to ask before each call |
| **Reminders and scheduled tasks** | Set in one sentence: "Remind me to check my calendar at 9 on weekdays", "Summarize yesterday's journal every day at 8". Actions a scheduled task gets blocked on can be approved once and allowed next time |
| **To-dos** | Drag tasks onto a week or month calendar, search groups, titles and subtasks, and review completed tasks. Supports reminders, repeats, stars and manual ordering. Saved in `Kaze/待办/` in your notes folder in Obsidian Tasks format. You can also say "add a to-do" in chat |
| **Quick summon** | Press <kbd>⌥ Space</kbd> / <kbd>Alt+Space</kbd> in any app to ask a question, jot something down or set a reminder |
| **Use your computer** | No folder or setup needed: ask Kaze to find files, read them (including Word, PDF and Excel), edit them, or run commands. It asks before changing files, every change can be undone, and it stays away from places that hold passwords, keys and browser data |
| **Approval modes** | Ask every time / approve for me / allow everything, chosen per conversation. With "approve for me", Kaze judges first: harmless commands run; deleting files, changing system settings or sending things to the internet still ask |
| **Many models** | DeepSeek, Kimi, Qwen, Zhipu GLM, Claude, OpenAI, Gemini, plus any OpenAI- or Anthropic-compatible endpoint. Per-conversation model choice, and thinking effort follows each model's real capabilities |
| **Usage** | Tokens, cache hits and cost for every answer, in CNY or USD. With DeepSeek or Kimi you can also see your account balance |

## Install

Download the latest version from [Releases](https://github.com/willsshan/kaze/releases): the `.dmg` for macOS (Apple silicon), `Kaze-Setup-….exe` for Windows. You can also run it from source as described below.

Once installed, Kaze checks for new versions on its own (Settings → About & updates). On Windows the update downloads in the background and installs with one click; on macOS, drag the downloaded app into Applications to replace the old one. The first launch after an update tells you what changed; the full history is in [CHANGELOG.md](CHANGELOG.md) (in Chinese).

The installers aren't signed yet. On macOS, the first time you open Kaze, go to System Settings → Privacy & Security and click "Open Anyway". On Windows, when you see "Windows protected your PC", click "More info → Run anyway".

## Run from source

You need [Node.js](https://nodejs.org) 22 or newer.

```bash
git clone https://github.com/willsshan/kaze.git
cd kaze
npm install
npm run dev
```

On first launch Kaze walks you through connecting a model provider (enter an API key) and choosing a notes folder. API keys are encrypted with the system keychain and stored only on your computer.

During development you can also put keys in a `.env` file at the project root (see `.env.example`). That file is never committed.

## Development

```bash
npm test                              # all tests
npm run typecheck                     # type-check the core
npm run typecheck -w @kaze/desktop    # type-check the desktop app
npm run dist -w @kaze/desktop         # build the macOS installer (.dmg)
npm run dist:win -w @kaze/desktop     # build the Windows installer (.exe); works on a Mac too
npm run smoke -w @kaze/desktop        # real-machine test: install the built package, launch it once, check the core and UI start
```

On every push, CI runs type checks, tests and packaging on both macOS and Windows, then actually installs and launches the app (on Windows it also installs into a folder with Chinese characters in the path).

Releasing: bump `version` in `apps/desktop/package.json`, add a section for the version at the top of `CHANGELOG.md` (users see it after updating), commit, then push a matching tag (for example `git tag v0.1.0 && git push origin v0.1.0`). CI creates a draft release, uploads the tested installers from both platforms, and publishes it once both are there.

### Project layout

```
packages/core      Kaze Core: agent runtime, memory, notes, search, tools, MCP, reminders; serves a local HTTP API
  src/agent        chat runtime, tools, prompts, long-chat compaction
  src/memory       always-on memory, background review, daily notes
  src/vault        reading and writing the notes folder, write journal (undoable)
  src/search       full-text search over notes and past chats (CJK n-grams + SQLite FTS5)
  src/llm          model providers and usage accounting
  src/ssh          servers: command classification, masking, activity log
  src/databases    databases: SQL classification, read-only execution, dry runs, activity log
  src/vision       looking at images for models that can't
  src/computer     Computer Use: native driver and MCP backend
apps/desktop       Electron desktop app
  src/main         main process: starts the core, tray, global shortcut, system notifications
  src/renderer     UI (React)
```

The core runs in an Electron utilityProcess, listens only on `127.0.0.1` and requires a token. Data is stored in SQLite (Node's built-in `node:sqlite`, so there are no native modules to compile).

### Where your data lives

| | macOS | Windows |
|---|---|---|
| Chats, indexes, settings, connection logs | `~/Library/Application Support/Kaze` | `%APPDATA%\Kaze` |
| Memory and notes | the notes folder you chose (default `~/Kaze`) | the notes folder you chose (default `%USERPROFILE%\Kaze`) |

## Roadmap

- [x] Chat, memory, notes, change log
- [x] Skills, MCP, reminders and scheduled tasks, quick summon
- [x] Global search, turn a chat into a note
- [x] macOS and Windows 11
- [ ] Search notes from global search too
- [x] Multiple agents (each with its own persona, memory, chats and scheduled tasks)
- [x] Character cards: export an agent to a file and import it on another computer
- [x] Group chat: agents working together (@mentions, automatic pick, relays, group notice)
- [x] Group orchestration: read-only lead planning, isolated worker contexts, independent read-only review and rework
- [ ] More group chat v2 features: brainstorming, group scheduled tasks
- [x] Work in a folder (read and write files, run commands) with approval modes
- [x] Use your computer without picking a folder (find, read and write files, run commands)
- [x] Servers over SSH: permission levels, red-line confirmation, masking, backups and undo, activity log
- [x] Databases (MySQL, PostgreSQL): read-only queries, dry runs before changes, red-line confirmation, masking, activity log
- [x] Redis and Kafka connections
- [x] Browser Use and Computer Use
- [x] Images: paste or drop screenshots; models that can't see images get a transcription
- [x] To-dos: groups, due reminders, subtasks, repeats, stored in your notes folder
- [x] OS-level sandbox for running commands (Seatbelt on macOS, Bubblewrap on Linux)
- [x] Update checks (one-click update on Windows)
- [ ] Signed installers (automatic replacement on macOS)
- [ ] Chat with Kaze from messaging apps
- [ ] English interface

## License

Kaze is released under the [MIT License](LICENSE) © Jayton (willsshan).

The bundled skill presets are adapted from [affaan-m/ECC](https://github.com/affaan-m/ECC) (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the full notice.
