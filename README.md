<div align="center">

<img src="docs/img/icon.svg" width="68" height="68" alt="Agent World icon" />

# Agent World

**A 3D village dashboard for AI coding agents in herdr — spatial status, live terminal, plan & review cards, mobile PWA push reply, and multi-PC view.**

**English** · [한국어](README.ko.md) · [Homepage](https://agent-world.ksyoon.com/)

[![Latest Release](https://img.shields.io/github/v/release/KyongSik-Yoon/agent-world?label=Release&color=3B6EF5&style=flat-square)](https://github.com/KyongSik-Yoon/agent-world/releases/latest)
[![Platform](https://img.shields.io/badge/Platform-Linux%20%C2%B7%20macOS-1A2238?style=flat-square)](#use-as-a-herdr-plugin)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%20%2B%20herdr%200.9.5%2B-D77757?style=flat-square)](#use-as-a-herdr-plugin)
[![Agents](https://img.shields.io/badge/Agents-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Sakana%20Code-4A4F8C?style=flat-square)](#how-it-knows)
[![Homepage](https://img.shields.io/badge/Homepage-agent--world.ksyoon.com-2FBF71?style=flat-square)](https://agent-world.ksyoon.com/)
[![License: MIT](https://img.shields.io/github/license/KyongSik-Yoon/agent-world?color=2FBF71&style=flat-square)](LICENSE)

<br />

<a href="https://agent-world.ksyoon.com/">
  <img src="docs/img/demo.gif" alt="Agent World demo: spatial status on a 3D island, live terminal and plan approval, mobile PWA with push reply, and multi-PC /all view with day/night theme" width="880" />
</a>

<sub>Interactive showcase at <a href="https://agent-world.ksyoon.com/">agent-world.ksyoon.com</a> · 100% local — binds to <code>127.0.0.1</code> only and exposes over Tailscale if desired.</sub>

</div>

---

**Agent World** turns the coding agents running in [herdr](https://herdr.dev) into a living 3D village in your browser. One agent is one character, and **where it stands is its status**. Send prompts, approve plans, inspect diffs/reviews, type directly into live terminals, and spin up new workspaces or worktrees without switching back to your terminal.

```sh
herdr plugin install KyongSik-Yoon/agent-world
```

Requires **herdr 0.9.5+** and **[Bun](https://bun.sh)** (verified on 1.4.4). Invoke `Agent World: open in browser` to open the dashboard — since herdr has no plugin command palette, bind it to a key once ([Use as a herdr plugin](#use-as-a-herdr-plugin)).

> **Language note:** The UI defaults to Korean. Switch to English anytime via the `EN` button in the top bar (remembered per browser), `?lang=en`, or `AGENT_WORLD_LANG=en`. All screenshots below come from a synthetic mock session (`dev/mock-herdr.ts`).

## Features

### Where They Stand Is Their Status

<img src="docs/img/overview.webp" alt="Four houses and nine agents on an island. Two finished characters wait in the plaza under green beams, and the list on the left is grouped by needs input, done, working and idle" width="960" />

| Status | Where the character stands |
| --- | --- |
| **Working** | In the yard of its workspace house, with a speech bubble showing its current action. |
| **Needs input** | Walks out to the gate of its house and jumps under a **red beam**. |
| **Done** | Walks out to the central plaza and waits under a **green beam** until marked seen. |
| **Idle** | Dozes beside the house (dimmed). |

No need to cycle through terminal tabs — just glance at who is jumping at a gate or waiting in the plaza. Press `N` to step through every agent that needs your attention.

### Status Window, Prompts & Live Terminal

<img src="docs/img/detail.webp" alt="The status window of a working character: model, effort, context, branch, last prompt and reply, with the quick-key row and input below. The camera frames the house it lives in, and its terminal runs in the centre below" width="960" />

- **Full context at a glance** — Click a character to see its model, effort, context usage, git branch, last prompt and reply (`Copy` grabs original Markdown), the output of the command you just ran (`/context`, plugin commands and others that never reach the model; Claude Code), expandable activity log (tap any summary line to read the full reply or exact shell command), and live terminal.
- **Smart camera framing** — Focuses on the agent's house (or the plaza when done), stays put when picking a housemate, does not chase walking agents, and restores your previous view on close (`✕` / `Esc`). Drag the left edge of the status window to resize (double-click to reset).
- **Verified prompt delivery, attachments & draft preservation** — Type in the input (`C`; `Enter` sends, `Shift+Enter` newline; on touch devices `Enter` adds a newline and the button sends). Delivery is confirmed only when the user turn appears in the agent's log (or enters Claude Code's queue). Paste, drop, or pick up to 8 files of any kind — images (PNG/JPEG/GIF/WebP, 10 MB each) show as thumbnails, everything else (PDF, logs, archives…; 50 MB each) by name and size. Pasting 10,000+ characters of text into the input automatically attaches it as a `.txt` file. In-progress prompt inputs, attachments, question answers, and plan/diff line comments are preserved across pane switches, closing/`Esc`, and reloads (up to 24 hours).
- **`/` Skill & Command Picker** — Type `/` at the start of the input in **Claude Code**, **Antigravity**, or **Sakana Code** sessions to filter skills and safe built-in commands (`/clear`, `/compact`, `/context`, plus Antigravity prompt commands `/plan`, `/goal`, `/grill-me`, `/teamwork`, `/boost`, `/browser`, `/schedule`, `/learn`). Inserts `/name ` without sending immediately.
- **Stop & session-only model switch** — Click `Stop` while working to send Esc cleanly (stops queued prompts and background agents in Claude Code without triggering a false "Done" alert). Use `Switch…` on Claude Code, Codex and Antigravity sessions to change model/effort for **that session only** without mutating global harness defaults. Antigravity sessions that herdr restores come back on the default model, so the world puts each one back on the model it was using.
- **Direct inline & full-screen terminal** — On wide screens the pane streams live between the roster and status window; click to type straight into it (full keyboard & IME/Korean support; `Shift+Esc` or click outside to release). While typing, mouse clicks, hover and the wheel (fullscreen Claude Code) go to the terminal too. A header button stretches it to full height and back. Press `` ` `` to open it full-screen with `Scrollback` (including line-by-line mouse-wheel scrolling for fullscreen Claude Code) and your **ghostty** color theme and fonts served straight to desktop and mobile.
- **Done confirmation** — Finished agents wait in the plaza until you click `Mark as seen` (`D`) or send a follow-up prompt (with toast undo). Press `Enter` (`Open in herdr`) to jump to the pane and raise the terminal window on Hyprland.

<img src="docs/img/terminal.webp" alt="The terminal opened large, showing the agent's screen with its colours; keystrokes go straight to the pane" width="960" />

### Questions, Plans, Artifacts & Reviews

<img src="docs/img/blocked.webp" alt="Needs input: the character stands at its gate inside a red ring, and the agent's own permission dialog is shown at the top of the status window" width="960" />

- **Live permission & question dialogs** — When an agent blocks for input, the exact terminal dialog appears at the top of the status window with a quick-key row (`1`, `2`, `3`, `Esc`, `Tab`, arrows) so every harness and version works faithfully.
- **Answer questions in place (`desk-look 0.83.1+`, Antigravity)** — Question cards opened by Claude (`desk-look`) and `ask_question` dialogs opened by Antigravity (`agy`) are drawn as a form instead of a terminal mirror: click options (multi-select included) or write your own answer, then `Send answer` (or Enter) delivers every question at once and confirms delivery from the session log. Other permission prompts and dialogs keep using the terminal view and quick keys above.
- **Interactive Plan Reader (`desk-plan`)** — Plan approval cards get `Read plan` (also in the full terminal header) showing formatted Markdown, live updates as the agent revises, one-click `Approve & start`, `Ask for changes` (`Ctrl+Enter`), and **Line comments** (click a line or range to attach quoted feedback), also right on the rendered text per paragraph, list item or table row — mouse-free with `J`/`K` to move, `Shift` to extend, `C` to comment, `L` for the line view, `I` for the note box. Guards against double-answering if already answered in the terminal, and verifies delivery from the session log.
- **Antigravity Artifacts** — Artifacts awaiting approval (`/artifact to review`) and research/audit reports open in the same reader with `Approve and proceed`, `Ask for changes`, and line comments.
- **Review Reports (`desk-review`)** — After `/desk-review:simplify-review`, press `R` (`Read review`) to inspect open findings, fixes, and skipped cleanups on desktop or phone, check items, add notes, and click `Fix` to dispatch them back to the agent.
- **Markdown Previews (`desk-look`)** — Markdown documents written or previewed by Claude get `Read` (`M`) in the status window with live reload and line-comment replies. Review, document, and artifact cards show age (`"3h ago"`) and can be dismissed with `×`.
- **Code in replies** — Code inside replies, documents, and MR descriptions is drawn the way Read Changes draws it: the file name and line numbers the agent typed as text move into a header and a number column, added and deleted lines are tinted, and copying gives you the code alone. In the large reader, click a line number to comment on that line. When a file named in the reply is part of the agent's changes, click its name (`src/app.ts:42`) or the code box's header to jump to that line in Read Changes (`G` in the large reader), and lines those changes added are tinted green in the quoted code.
- **Mermaid diagrams** — ` ```mermaid ` blocks in replies, documents, and MR descriptions are drawn as diagrams. `Code` in the box header switches to the source and back, and wide diagrams scroll sideways inside the box. The renderer is downloaded only when a diagram first comes into view.
- **Read Changes (MR/PR review)** — `Read changes` (`G`) shows every file the agent's branch changed in one window: the file list or the MR description on the left, the diff on the right, and code links in the description jump to that line. Comment on diff lines or on the paragraphs, list items, and table rows of the description, with the same keys as the other readers (double-click, `J`/`K`, `Shift`, `C`, `I` — they act on the pane you touched last, and `S` switches the left pane); `N`/`P` hop between changes, `←`/`→` between files, `L` opens the whole file, and `V` marks it viewed. On a desktop, `F` fills the screen, and dragging the line between the panes changes the split — drag it to an edge to fold that side (`B` folds the left), double-click it to reset. `Send comment` (`Ctrl+Enter`) sends the comments to the agent only — nothing is posted to GitLab or GitHub. Code comes from local git, so uncommitted edits show too, and once everything is pushed or merged it shows that last landed change, labeled as such. If the agent worked on another branch and switched back, that branch is shown instead, with its name up front; the description needs `glab` or `gh`. If the agent answered by slicing the change into pieces of work (a numbered table titled `slices` or `덩어리` with file names and line numbers — skills like `/mr-slice` do this), a `Slices` pane comes up first: it shows only the code of the slice you pick, `←`/`→` walk through them from number 1, and changes the table does not mention are gathered under `The rest`. When the agent is reviewing another MR/PR without switching branches — you called a review skill with its number (`/code-review 12`), or the agent pulled its code (`glab mr diff 12`, `gh pr diff 12`) — the window shows that MR's changes, read from the fetched commit, instead of the folder's branch, and one button switches between the two. Click a merge or pull request of this repository written in a reply, a plan, or an MR description (its URL, `MR !12`, `PR #12`) to open its changes right there. If its commits are not on this PC they are fetched once from the remote, without touching your branches or working folder; `Ctrl`+click on a URL still opens a new tab.

### Build Workspaces, Worktrees & Usage Tracking

- **Build a house (`B`)** — Pick folder, name, worktree option, agent harness, session-only model/effort, and initial prompt in one dialog. Claude Code supports per-session **Code Mode (experimental)** — Code Mode residents wear a dark visor with a lit `>_` prompt, and Claude residents reflect model tier by build (Haiku small, Sonnet medium-small, Opus standard, Fable largest with a golden star).
- **Villages (`P`)** — Group 1–N local houses (repositories) into a village with a lead (coordinator) and residents. Because each resident runs in its own local worktree annex, repo-level settings, hooks, and local environments stay intact while coordinating across Claude Code, Codex, Antigravity, and Sakana Code. Add or edit existing residents, launch new ones, filter the roster with the village picker, share village rules (`INSTRUCTIONS.md`) and a notebook (`MEMORY.md`), and track live auto-reporting of completions/blocks to the lead via the scoped CLI (`scripts/project-ctl.ts`) or session-only MCP (`scripts/project-mcp.ts`).
- **Main house + worktree annexes** — Worktrees of the same Git repository share a single lot: the main checkout is the main house and linked worktrees appear as annexes beside it. Click any house sign for `New resident`, `New tab`, `Add worktree`, rename, or safe demolish (lists running agents before closing).
- **Plan & limit usage bar** — Displays each harness's logo and peak window percentage (5h, 7d, per-model; orange ≥ 70%, red ≥ 90%). Click to inspect plan name, usage, remaining quota, and reset time.

### Mobile PWA & Push Notification Reply

<p align="center">
  <img src="docs/img/phone.webp" alt="The world at phone width" width="300" />
  &nbsp;
  <img src="docs/img/phone-detail.webp" alt="A needs-input status window on a phone, with two rows of quick keys under the dialog" width="300" />
</p>

- **Thumb-friendly & battery-conscious mobile UI** — On narrow screens, the HUD moves to the bottom bar (usage, status counts, `Next up`); tap status counts to open the roster drawer. When any filter is active, a `Showing N/M · Clear all` bar appears at the top of the list and the mobile list button switches to a blue funnel indicator. While a full-screen reader (changes, plans, docs, villages) or full-screen terminal is open on a phone, background updates to the hidden 3D scene, roster, and status window pause and flush once on close to save battery. Mobile readers also compress the footer input and line-comment bar to a single row for more reading space. Touch terminals include sticky `Ctrl`/`Alt` modifiers, special keys (`Esc`, `Tab`, arrows, `Ctrl+C`), and portrait line wrapping that preserves table alignment.
- **Installable Home-Screen App (PWA)** — Install via Chrome (`Install app` / `Add to Home screen`) or iOS Safari (`Add to Home Screen`, iOS 16.4+ for push). Open pages auto-reload cleanly when the server upgrades (waiting if you're typing).
- **Web Push with inline Reply (Phone & Wear OS)** — Toggle the bell button per device for end-to-end encrypted background alerts (push relays cannot read message contents):
  - **Done alerts** on mobile include up to ~1,000 characters of the last reply and an inline **`Reply`** box on Android Chrome & paired **Wear OS** watches to send the next prompt straight from the notification. If a sleeping phone cannot reach your PC, the reply is retried a few times, then the notification offers **`Send again`** (it is never delivered twice).
  - **Plan & question alerts** (`desk-plan`, `desk-look 0.83.1+`, Antigravity) support direct **`Approve` / `Approve or change`** and numbered **`Answer`** replies from phone or watch.
  - **Active-device routing** — While you are actively using a PC (window active within 5 min, or desktop Chrome idle detection within 2 min), alerts stay on the PC only; step away and unanswered alerts (within 7 min) automatically forward to your phone.
  - `/compact` announces *"Conversation compacted"* instead of *"Done"*; automatic mid-turn compactions stay silent.

### Multi-PC View (`/all`) & Day/Night Theme

<img src="docs/img/all.webp" alt="All-worlds view showing multiple PCs as separate floating islands, including a locked server" width="960" />

<img src="docs/img/night.webp" alt="The world in the night theme: a dark blue island with name tags and speech bubbles" width="960" />

- **Several machines on one screen (`/all`)** — Gather Agent Worlds across multiple PCs over Tailscale. Each machine renders as a lightweight SVG floating island (0 FPS when idle, no Three.js overhead); click an island to enter its full 3D world. Keys stay in your browser — the gathering server never stores other machines' access keys, and locked worlds expose no agents or statuses until unlocked.
- **Day & Night theme** — Follows your device's light/dark preference automatically; press `T` to cycle `Follow device → Day → Night`.

## Controls & Shortcuts

**Camera:** drag to rotate · `Space`+drag (or middle/right-button drag) to pan · scroll wheel to zoom · `H` (`⌂`) to reset.

| Key | Action | Key | Action |
| :---: | --- | :---: | --- |
| `N` | Next agent needing attention | `B` | Build a new house (workspace) |
| `C` | Focus prompt input | `Enter` | Open pane in herdr |
| `` ` `` | Open full-screen terminal | `/` | Search agents, spaces & models |
| `D` | Mark finished agent as seen | `H` | Reset camera home |
| `R` | Read `desk-review` report | `T` | Cycle Day / Night theme |
| `M` | Read `desk-look` document | `Esc` | Close active window / panel |
| `A` | Read the last reply in a large view | `Alt`+`1`–`9` | Select the Nth agent in the roster, top to bottom |
| `J` / `K` | Select the next / previous agent in the roster | `G` | Read changes (branch diff & MR description) |
| `P` | Open the Villages view | `?` | Open shortcuts help |

Shortcuts work by physical key position even under Korean IME and are disabled while typing in an input or terminal (except `Alt`+`1`–`9` to switch agents).

## Use as a herdr Plugin

```sh
herdr plugin install KyongSik-Yoon/agent-world
```

Once installed, herdr automatically starts the Agent World server per session (stopping it 1 minute after the herdr session exits). Four plugin actions are registered:

| Action | ID | Description |
| --- | --- | --- |
| `Agent World: open in browser` | `open` | Starts the server if needed and opens it in your browser with the access key. |
| `Agent World: show address` | `info` | Popup showing the keyed URL for first-time setup on another device (`o` open · `r` restart · `s` stop). |
| `Agent World: restart` | `restart` | Restarts the server (after an update or config change). |
| `Agent World: stop` | `stop` | Stops the server for the current herdr session. |

Bind the common actions in `~/.config/herdr/config.toml` and run `herdr server reload-config`:

```toml
[[keys.command]]
key = "prefix+shift+o"
type = "plugin_action"
command = "kyongsik-yoon.agent-world.open"
description = "Agent World: open in browser"

[[keys.command]]
key = "prefix+i"
type = "plugin_action"
command = "kyongsik-yoon.agent-world.info"
description = "Agent World: show address"
```

Run unbound actions from inside a herdr pane:

```sh
herdr plugin action invoke restart --plugin kyongsik-yoon.agent-world
```

Configure `AGENT_WORLD_*` variables in the `env` file inside the folder printed by `herdr plugin config-dir kyongsik-yoon.agent-world`, then run `restart`:

```sh
AGENT_WORLD_LANG=en
AGENT_WORLD_READONLY=1
```

Logs: `herdr plugin log list --plugin kyongsik-yoon.agent-world` and `server.log` in the plugin state directory.

## Run Directly & Remote Access

```sh
git clone https://github.com/KyongSik-Yoon/agent-world
cd agent-world
bun install
bun start            # Agent World → http://127.0.0.1:4780/#k=<key>
```

Open the printed keyed URL once per browser; afterwards plain `http://127.0.0.1:4780` works. Run `bun run url` anytime to reprint the active address.

### Expose to Phone / Other Devices (Tailscale Only)

Never expose Agent World to the public internet. Serve it inside your private tailnet via `tailscale serve` (HTTPS mode only — `tailscale funnel` and raw `--tcp` forwarding are refused):

```sh
AGENT_WORLD_TRUST_HOSTS=<host>.<tailnet>.ts.net:4780 bun start
tailscale serve --bg --https=4780 http://127.0.0.1:4780
```

### Multi-PC Gathering (`/all`)

```sh
# Gathering machine (other machines already exposed on tailnet as above)
AGENT_WORLD_WORLDS="Laptop=https://lap.<tailnet>.ts.net:4780,Build=https://build.<tailnet>.ts.net:4780" bun start

# Other machines — adds an "All worlds" button to their top bar
AGENT_WORLD_ALL=https://desk.<tailnet>.ts.net:4780/all bun start
```

### Environment Variables

| Variable | Description |
| --- | --- |
| `AGENT_WORLD_PORT` | Fixed port (`4780` for default herdr session; deterministic `4781–4879` per named session; auto-shifts up to 10 ports if busy unless explicitly set). Loopback only. |
| `AGENT_WORLD_LANG` | Default UI language: `en` for English, Korean otherwise. Overridable per browser via `EN`/`한` or `?lang=en`. |
| `AGENT_WORLD_READONLY=1` | Read-only mode: rejects prompts, keystrokes, create/close actions, and `Open in herdr`. Viewing still requires the key. |
| `AGENT_WORLD_TRUST_HOSTS` | Comma-separated `tailscale serve` hosts (`host.tailnet.ts.net:4780`). Accepts only requests from the same Tailscale user account. |
| `AGENT_WORLD_WORLDS` | Comma-separated `Name=URL` list for the `/all` multi-PC overview. |
| `AGENT_WORLD_NAME` | Island label for this machine in `/all` (defaults to hostname). |
| `AGENT_WORLD_ALL` | URL of the `/all` hub to link back to from the top bar. |
| `AGENT_WORLD_OUTSIDE=1` | Also display sessions running outside herdr while attached to herdr. |
| `AGENT_WORLD_RAISE=0` | Do not raise the terminal window when clicking `Open in herdr`. |
| `AGENT_WORLD_CLAUDE_USAGE_API=0` | Disable polling Anthropic's OAuth usage endpoint for Claude Code. |
| `HERDR_SOCKET_PATH` | Path to the herdr socket (default `~/.config/herdr/herdr.sock`). |
| `AGENT_WORLD_DEV=1` | Rebuild frontend bundle on every request (`bun run dev`). |

## Security

Because Agent World streams terminal output and can type into panes:

- **Loopback + per-user access key** — Binds strictly to `127.0.0.1` and requires a secret key on every `/api` request, stored owner-only (`0600`) at `~/.local/state/agent-world/key`. Delete the file and restart to rotate the key. Treat keyed URLs like passwords.
- **Same-origin scoped mutations** — Write endpoints require same-origin `POST` and target only live panes, tabs, and workspaces currently registered in herdr.
- **Content-Security-Policy** — Prevents agent-generated output from executing as script.
- **Tailscale identity check** — Remote requests must carry the access key **and** originate from the same personal Tailscale account (tagged devices and `tailscale funnel` are rejected).

## How It Knows

Agent World installs **no hooks** into coding harnesses and leaves your harness configs untouched. It reads only the herdr socket and local log files (the single external call is optional Claude Code usage polling):

- **herdr RPC socket** — `session.snapshot` lists panes, agents, statuses, and session IDs; control goes through `agent.prompt`, `pane.send_input`, `workspace.create`, `agent.start`, etc.
- **Local session logs** — Tails only the end of each session file for model, effort, and live activity; full text is fetched on demand when you expand a log line.

| Harness | Local log path | Plan & limit usage source |
| --- | --- | --- |
| **Claude Code** | `~/.claude/projects/*/<session>.jsonl` | Polls `api.anthropic.com/api/oauth/usage` every 3 min using Claude's local sign-in token (read-only, backs off on 429/errors; disable via `AGENT_WORLD_CLAUDE_USAGE_API=0`). A newer copy of the same API response left by a statusLine script (`$XDG_RUNTIME_DIR/claude-statusline/statusline-usage-cache.json`) takes precedence; `~/.herdr/statusline-last.json` is used only when no API value is available. Plan name from `~/.claude.json`; context window size from `~/.herdr/statusline-context/`. |
| **Codex** | `~/.codex/sessions/YYYY/MM/DD/rollout-*-<session>.jsonl` | `rate_limits` in session log `token_count` rows (latest session). |
| **Antigravity** | `~/.gemini/antigravity-cli/brain/<session>/.system_generated/logs/transcript_full.jsonl` | `/tmp/agy-statusline-<uid>/last-payload.json` (if written by your statusLine script; also supplies per-model context window size). |
| **Sakana Code** | `<project>/.sakana/sessions/<session>.jsonl` (indexed via `~/.sakana/sessions.db`) | Pay-as-you-go (token usage & context window from session log). |

Other harnesses still appear as characters from herdr's title and status — add a log reader under `server/adapters/` for full detail. When herdr is not running, Agent World discovers sessions from logs active within the last 30 minutes.

<details>
<summary><strong>Good to know (edge cases &amp; details)</strong></summary>

- **"Seen" is Agent World's own record** (`~/.local/state/agent-world/seen.json`, or `seen-<socket-hash>.json` for named sessions). Agent World does not steal herdr's focus, so herdr's sidebar keeps its done indicator until you press `Open in herdr` or the agent starts working again.
- **Attached files** are saved under `~/.cache/agent-world/images/` (images) and `~/.cache/agent-world/files/` (everything else, keeping a sanitized form of the original name), auto-cleaned after 7 days, and passed by path to the pane: Claude Code turns image paths into `[Image #N]`, and other paths ride at the end of the prompt for the agent to open with its own tools.
- **Question & plan cards** from `desk-look` (0.81.5+) and `desk-plan` are promoted to *Needs input* via their marker files even while herdr reports the pane as working.
- **PWA notification naming on Android Chrome**: if another PWA is installed from the same tailnet host on port 443, notifications may show under that app's name. Move the other app to a distinct port, uninstall it from the phone, and re-enable the bell.
- **Left to the herdr TUI**: pane layout/resizing/moving, copy mode, mouse handling, plugin management, remote machines, and session management.

</details>

## Development

```text
server/   Bun server — herdr RPC, log tailing, SSE snapshots
  control.ts  control endpoints (prompts, keys, terminal mirror, create, close)
  models.ts   harness model lists, launch flags, session-only model switch
  agymodel.ts switching a running Antigravity session, putting its settings back, restoring models after herdr restarts
  usage.ts    plan & limit usage from local files + Claude Code usage API
  adapters/   per-harness log readers
  text.ts     localized server messages (Korean & English)
  key.ts      access key & owner-only state files
  push.ts     encrypted Web Push notifications
web/      three.js 3D scene and HUD
  detail.ts   status window (agent, shell, house), term.ts mirror, build.ts dialogs
  usage.ts    top-bar usage button & breakdown popover
  world/      island & plots (environment), characters, actors, layout, labels
  app/        PWA manifest, icons, push service worker (sw.js)
  i18n.ts     t() and language toggle; locale/en.ts English catalog
shared/   shared snapshot types
scripts/  plugin.ts (herdr lifecycle), version bump & check helpers
dev/      mock-herdr.ts, i18n-check.ts, perf/ (UI perf lint & headless GPU frame check)
docs/     GitHub Pages showcase (index.html) and assets (img/)
```

- `bun run probe` — Print current snapshot table without starting the server.
- `bun run url` — Print the running server's keyed address for the current herdr session.
- `bun run i18n` — Verify every UI string has an English entry in `web/locale/en.ts`.
- `bun run perf:lint` & `bun run perf` — Static animation lint and headless GPU Chrome frame-pacing check (`--compare` compares against a prior version). Required for changes under `web/`.

To test control actions safely without touching your active herdr session, spin up an isolated named session:

```sh
env -u HERDR_SOCKET_PATH -u HERDR_CLIENT_SOCKET_PATH -u HERDR_SESSION -u HERDR_ENV herdr --session aw-test server &
HERDR_SOCKET_PATH=~/.config/herdr/sessions/aw-test/herdr.sock AGENT_WORLD_PORT=4782 bun start
herdr session stop aw-test && herdr session delete aw-test
```

To mock usage values without reading real credentials, point `AGENT_WORLD_CLAUDE_LIMITS`, `AGENT_WORLD_CLAUDE_USAGE`, and `AGENT_WORLD_AGY_PAYLOAD` at fixture files with `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `AGY_HOME` redirected to empty directories.

## Notices & License

Brand marks and tile colours for Codex, pi, opencode, oh-my-pi, Grok, and Muse come from Collie's (MIT) icon data. Clawd and the Antigravity arch (both 3D characters and animated list logos) are original artwork drawn for this project. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Licensed under [MIT](LICENSE).
