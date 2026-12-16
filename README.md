<p align="center">
  <img src="apps/desktop/build/icon.png" width="96" alt="Kaze">
</p>

<h1 align="center">Kaze 風</h1>

<p align="center">A personal agent that knows you. Everything it remembers is Markdown in your own notes folder: readable, editable, and yours to keep.</p>

<p align="center">
  <a href="https://github.com/willsshan/kaze/actions/workflows/ci.yml"><img src="https://github.com/willsshan/kaze/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%2011-c0673e" alt="macOS | Windows 11">
</p>

<p align="center"><b>English</b> · <a href="README.zh-CN.md">中文</a></p>

![Kaze remembers what you talked about before](docs/screenshots/chat.jpg)

> The interface is currently in Chinese only. The screenshots show the Chinese UI.

## Why Kaze

Most AI assistants keep their "memory" on someone else's server. You can't see what they remember, and you can't take it with you. Kaze works the other way around:

- **Memory is plain Markdown files.** They live in a folder you own (a new one, or your existing Obsidian vault) and open in any editor. If you stop using Kaze, your notes stay.
- **Every write is recorded and can be undone.** Kaze writes freely in its own `Kaze/` folder. Before it changes one of your notes, it shows you the change and waits for your OK.
- **Your data stays on your computer.** Chats, indexes and usage are stored locally. Only the snippets a conversation needs are sent to the model provider you choose.

## Features

| | |
|---|---|
| **Chat** | Streaming answers, adjustable reasoning effort, a model per conversation. Long chats are summarized automatically, so they don't slow down |
| **Images** | Paste a screenshot, drag an image into the input box, or pick one with "+". Models that can see images look at it directly. For models that can't (such as DeepSeek V4 Pro), a vision model from the same provider (DeepSeek V4.1 Flash) looks first and transcribes everything in the image, so the main model answers from that instead of guessing. Works in group chats too |
| **Browser Use** | Reuses your installed Chrome, Edge, Brave, or Chromium via native CDP (no bundled browser download) to open dynamic pages, capture compact `[e1]` accessibility snapshots, extract readable text, take screenshots (feeding vision models or Kaze's vision fallback), and run single or batched interactions. Runs in an isolated profile that never touches your personal browser data, or attaches to an existing CDP port; sensitive actions (passwords, payments, submissions, deletes, scripts) always ask for confirmation |
| **Computer Use** | Lets Kaze operate desktop GUI apps on your computer: screenshots, mouse clicks, drags, scrolling, typing, key presses and window switching, with vision-capable models (DeepSeek, GPT, Claude, etc.). Pluggable backends: the built-in native driver (macOS / Windows, no extra install) or DSH MCP (`dsh --profile cua-mcp`). Web tasks still prefer the CDP browser tools and file tasks prefer the file tools; computer use is only for desktop GUI. Input and key presses are sensitive and always ask for confirmation, even in auto-approval mode |
| **Rich HTML & charts** | Renders interactive charts, dashboards, diagrams, tables, and prototypes inline in chat (`render_html`). Runs offline inside a strict sandboxed iframe with an independent CSP, live-syncs Kaze's four themes and light/dark mode, auto-resizes to content, and supports source view, copy, `.html` export, and fullscreen preview |
| **One-click DSH session import** | Auto-scans local DeepSeek Harness sessions (`~/.dsh/sessions` or `$DSH_HOME`), natively decoding plaintext `.jsonl` and multi-frame Zstandard `.jsonl.zstd` logs (v0–v4). Import all new sessions in one click or pick individually, with automatic deduplication, reasoning preservation, workspace folder binding, instant full-text search, and seamless continuation |
| **Memory** | Three layers of always-on memory: "About me", "Memory" and "Daily notes". After a chat, a background review writes down what's worth keeping |
| **Multiple agents** | For example a life assistant, a work buddy and a writing partner, switched from the top of the sidebar. Each has its own name, avatar, persona, memory, chats and scheduled tasks, and can't see the others' memory. "About me" is shared, so you only introduce yourself once. Export an agent as a character card (`.kaze` file) and import it on another computer |
| **Group chat** | Put several agents in a group (such as Product Team, Writing Studio, or Dev Squad). @mention someone to hand them a task; without a mention, either auto-pick the best fit or switch to **Lead orchestration** mode: the lead plans read-only into steps with acceptance criteria, workers execute in isolated contexts, an independent read-only reviewer (never the step's own worker) verifies and requests rework if needed, and the lead summarizes the final delivery. Also supports @mention relays with a configurable cap and a shared group notice |
| **Notes** | Full-text search across your notes (with Chinese word segmentation). Read, write and edit notes; edits need your approval and all of them go into the change log, where they can be undone |
| **Global search** | <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> searches questions and answers across every chat, jumps straight to the message, and steps through each hit |
| **Use your computer** | No plugins or setup: in any chat, ask Kaze to find files, read them (including Word, PDF and Excel), edit them, or run commands. It asks before changing files, every change can be undone, and it stays away from places that hold passwords, keys and browser data |
| **Work in a folder** | Pick a folder (a code project, say) and Kaze can read and edit files and run commands inside it. Each changed file can be undone, and an `AGENTS.md` in the project is followed automatically |
| **Servers (SSH)** | Connect with the SSH keys or passwords your computer already uses, and let Kaze investigate problems and fix configs. Each server is marked production or test, with permissions of read-only, ask every step, or approve for me (test servers only). Red-line actions such as deleting lots of files, rebooting, changing the firewall or SSH settings, or dropping databases require typing the server's name. Passwords in output are masked before the AI sees them, files are backed up before edits and can be undone, and every step goes into the server's activity log. Files on your computer that you paste the path of, pick with **+**, or drag into the chat can be read and uploaded to the server (a database dump to import, an install package) after you confirm; Kaze checks the upload matches the original before putting it in place. Files on the server can be downloaded to your Downloads folder |
| **Databases** | Add MySQL or PostgreSQL databases and let Kaze query or change data from any chat, or start a chat tied to one database with its own per-chat permission; databases only reachable from a server connect through a server you've already added. Queries run in a read-only transaction. Changes are dry-run first, so you see how many rows and which rows will change before you approve, and nothing is committed if the count no longer matches. Red-line statements such as unfiltered updates or deletes, dropping tables, or altering schemas require typing the database's name; passwords in results are masked before the AI sees them, and every statement goes into the activity log |
| **Approval modes** | Ask every time / approve for me / allow everything, chosen per conversation. With "approve for me", Kaze judges first: harmless commands just run; deleting files, changing system settings or sending things to the internet still ask you |
| **Turn a chat into a note** | One click turns a conversation (say, a whole production-bug investigation) into a structured note in your vault, with secrets removed and related notes linked |
| **Skills** | Compatible with the `SKILL.md` format (including multi-line YAML frontmatter and `skills/` repo imports). Includes curated engineering, security, and ops skills adapted from `affaan-m/ECC` to preview and install on demand. When you correct how something should be done, Kaze writes it into a skill and follows it next time |
| **Tools (MCP)** | Connect any MCP server by pasting the config from its README; tools can be set to ask before each call |
| **Reminders and scheduled tasks** | Set them in one sentence: "Remind me to check my calendar at 9 every weekday", "Summarize yesterday's journal every day at 8" |
| **To-dos** | Groups, due dates with reminders, subtasks, repeats, important flags, drag to reorder. Stored in `Kaze/待办/` in your notes folder in the Obsidian Tasks format; you can also just say "add a to-do" in chat |
| **Quick summon** | Press <kbd>⌥ Space</kbd> / <kbd>Alt+Space</kbd> in any app to ask a question, jot something down or set a reminder |
| **Many models** | DeepSeek, Kimi, Qwen, Zhipu GLM, Claude, OpenAI, Gemini, plus any OpenAI- or Anthropic-compatible endpoint |
| **Usage** | Tokens, cache hits and cost for every answer, in CNY or USD. With DeepSeek or Kimi you can also see your account balance |

![Search across chats](docs/screenshots/search.jpg)

![Turning a debugging session into a write-up note](docs/screenshots/note.jpg)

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
apps/desktop       Electron desktop app
  src/main         main process: starts the core, tray, global shortcut, system notifications
  src/renderer     UI (React)
```

The core runs in an Electron utilityProcess, listens only on `127.0.0.1` and requires a token. Data is stored in SQLite (Node's built-in `node:sqlite`, so there are no native modules to compile).

### Where your data lives

| | macOS | Windows |
|---|---|---|
| Chats, indexes, settings | `~/Library/Application Support/Kaze` | `%APPDATA%\Kaze` |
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
- [x] Images: paste or drop screenshots; models that can't see images get a transcription
- [x] To-dos: groups, due reminders, subtasks, repeats, stored in your notes folder
- [ ] System-level sandbox for running commands
- [x] Update checks (one-click update on Windows)
- [ ] Signed installers (automatic replacement on macOS)
- [ ] Chat with Kaze from messaging apps
- [ ] English interface

## License

Kaze is released under the [MIT License](LICENSE) © Jayton (willsshan).

The bundled skill presets are adapted from [affaan-m/ECC](https://github.com/affaan-m/ECC) (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the full notice.
