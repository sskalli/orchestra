# Orchestra workspace

Use Node.js 22.18 or newer. Run `npm ci`, then `npm link` to install the `orchestra` command.

## Launch modes

```bash
orchestra codex  /path/to/git/project
orchestra claude /path/to/git/project
orchestra claude ~/dev ~/work
orchestra codex:ID --project app=/path/to/app --project api=/path/to/api
orchestra demo
orchestra claude /path/to/git/project --desktop
```

Each path is a workspace folder: a Git repository, a monorepo, or a plain folder holding several repositories. Several paths become projects named after their folders. Folders may not be inside one another. `orchestra codex` uses a local Codex App Server and your ChatGPT sign-in. `orchestra claude` runs Claude Code sessions through the Claude Agent SDK with the sign-in from `claude auth login`, so usage counts against your Claude plan. Orchestra removes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from Claude sessions so they don't switch to API billing. Before starting, the launcher checks the sign-in and offers to run the login command. Worktrees and the changes view require a repository with a commit. The demo is a simulated workspace.

Codex starts on port 4317 and Claude on 4327. If a port is taken, Orchestra uses the next free one and prints the address. Browser layout and drafts are kept per address, so a workspace that moves to another port starts with a default layout. The underlying server options still work: `npm run workspace -- --engine claude --live /path`, `--provider ID`, and `--project ID=/path`.

All configured repos share one session list. Define each repository ID once. The workspace identity is based on resolved paths and IDs. Argument order does not affect it. A single-repository workspace keeps its identity if you change only its repository ID. Codex, each custom Codex provider, and Claude keep separate saved tasks for the same repositories.

### Desktop app

Add `--desktop` to any launch to open the workspace in the Orchestra desktop window instead of the browser. It runs the same local server, and `npm run desktop -- claude ~/dev/app` works without `npm link`. `orchestra --desktop` alone, or the installed app started from the OS menu, reopens the last desktop workspace. The first time, it asks for the engine and one or more folders. If the engine is signed out, the app names the login command to run in a terminal.

Closing the window keeps Orchestra running in the system tray. **Show Orchestra** in the tray menu, or launching it again, brings the window back. **Quit** in the tray menu or Ctrl+Q stops the server. Only one desktop app runs at a time. Unseen alerts show as a badge count where the desktop supports it and as a yellow dot on the tray icon. A new alert sends a system notification while the window is not focused, and clicking it opens the task's chat. Links to other sites open in your browser.

`npm run desktop:dist` builds a Linux AppImage and deb package in `release/`. The configuration also lists macOS (dmg) and Windows (nsis) targets. On Ubuntu 24.04 and later, Electron's sandbox helper needs root ownership when run from source; the launcher prints the command, or use `npm run desktop:dev -- claude ~/dev/app`, which sets `ORCHESTRA_DESKTOP_NO_SANDBOX=1` to open the window without Chromium's sandbox. The AppImage and the deb package handle this themselves.

| Setting | Purpose |
| --- | --- |
| `ORCHESTRA_PORT` | Use this exact local HTTP port. |
| `ORCHESTRA_STATE_DIR` | Override where live workspace state is stored. |
| `CODEX_BIN` | Set the Codex executable path. By default Orchestra looks on `PATH`, then in the ChatGPT desktop app. |
| `CODEX_MODEL` | Override Codex model selection for new tasks. |
| `CLAUDE_BIN` | Run a specific Claude Code executable instead of the one bundled with the Agent SDK. |
| `CLAUDE_MODEL` | Override Claude model selection for new tasks, for example `claude-opus-5-5`. |

For a separately configured Codex provider, define it in Codex's configuration and launch with `orchestra codex:ID`. Use a dedicated environment variable for that provider's credentials. Orchestra strips `OPENAI_API_KEY` and `CODEX_API_KEY` from the App Server process.

### Claude sessions

Claude tasks load your Claude Code settings and the repository's `CLAUDE.md`, as `claude` does in a terminal. Claude reads every workspace folder without asking. A repository's `AGENTS.md` and `CLAUDE.md` reach the agent the first time it works in that repository, on Codex from the following turn, so a task in a folder of many checkouts reads only the ones it needs. Claude runs sandboxed commands without asking from the first message: the sandbox lets them write only the task's own folder, the repositories you allowed and tool caches such as `~/.npm`, and reach only the hosts you allowed. Until a task may write somewhere, it asks before edits. Once you allow a repository, Claude edits it directly, from that moment on. A command that asks to run outside the sandbox always asks you first. Anything outside the allowed folders still comes to the chat for approval. Claude subagents appear under their task in the session list. A task that starts background subagents keeps its turn open until they finish: it can end its reply, ask you a product question, and take your answers and messages right away while the subagents keep working. The composer shows how many subagents it is waiting for. Stopping the turn stops its subagents too. If Orchestra stops during a Claude turn, that turn is reported as interrupted after restart, because Claude Code runs as a child of the Orchestra server.

## Task flow

- The workspace opens on three panels: the **Orchestrator** chat on the left, **Sessions** in the center, and the selected **Conversation** on the right. Each panel header can **Focus** the panel (most of the screen; Esc returns) or **Collapse** it to a rail; click a rail to expand it. Ctrl+Alt+1, 2 and 3 bring the orchestrator, the list or the conversation forward. Drag the divider beside a compact panel to set its width, or focus the divider and use the arrow keys (Shift for bigger steps, Home and End for the limits); double-click it to return to the default width. Each panel keeps its width for whenever it is compact, and the leading panel takes the rest. Windows narrower than 900px show one panel at a time with tabs. The layout, the list's filter and sort, and drafts are kept across reloads.
- The left panel holds the **Orchestrator**, a regular session that keeps the panel; its first message creates it. Ask it what the other sessions are doing, to look into one, to start a session for a separate piece of work, or to pass a message to one; its messages appear in that session's chat as "From the orchestrator: …", queued if the session is busy. It never answers a session's questions or approvals for you. On Codex, an orchestrator chat started before these tools existed lacks them: use **Start a new orchestrator chat**.
- The session list shows each task's status as a coloured dot, what it is doing or last said, observed tokens (marked * when some turns were not measured, including its subagents), and when it started and last changed. Subagents are not rows of their own: the selected session shows how many it has and how many are working, and that line opens a list of them. Filter by status, search, or sort by recent activity, status or name. Arrow keys move through the list and Enter opens the conversation; clicking empty space in the list closes it. The **…** button on a session (shown on hover) offers **Stop current turn** while it runs, **Rename** (in place; Enter saves, Esc cancels), **Archive** and **Delete permanently**. **Cards** shows the same sessions as cards, as many per line as the panel fits; arrow keys move between cards. The orchestrator's menu offers **Start a new orchestrator chat** (archives the current one; your next message starts a fresh one) and **Delete orchestrator chat**. An archived orchestrator chat can be restored only after archiving the current one.
- Use **+** (or **New session**) to open an empty chat in the right panel, laid out like any session's conversation. Write the first message and press Enter to start the session; Shift+Enter adds a line. Click **New session** in its header to give it a name; otherwise it uses the first line of your message. There is no repository to pick: every task can read all workspace folders.
- The session list's **Needs attention** and **Failed** filters show pending questions, approvals and failures. Selecting a session jumps to its latest reply, brings its conversation forward and keeps the list beside it. **Show changes** opens the task's changes beside the chat when the panel has room, or as a **Changes** tab otherwise. Closing the chat returns to the overview.
- Native Codex and Claude subagents belong to their task. Their transcripts are read-only; give further instructions in the task's chat.
- Product questions keep their source message and pending status across restart. Answer in the task chat and the agent can link your reply to the question. Unrelated replies leave it pending. The count in the tab title and the tab icon's dot show only notifications you have not seen: opening the task's chat while the page is visible marks them seen. Archiving or deleting a task removes its notifications and its subagents’.
- The first time a task writes to a repository, its chat asks once. **Allow for this task** lets it write that whole repository, including its Git data, for the rest of the task; the card lists the repository folder. Ask for a change in chat as usual. The agent works in a linked worktree under `<repository>/.worktrees/` on a new branch, commits there, and leaves the main checkout as you left it unless you ask otherwise. It does not open pull requests, and it pushes or publishes a branch only when you ask. Orchestra posts a **Git** note in the chat for each new commit, new branch, push, or published branch the task made. A pull, fetch or reset is not reported. When two tasks work in the same repository at once, the second one gets a warning and is told to stay in its own worktree, and Git activity that could belong to either task is not shown in either. **Show changes** lists the local checkout, compared with its contents when the task started, and each worktree the task created.
- Network access is asked per host, separately from write access, so a push or package install comes to the chat the first time it reaches a host. **Allow for this task** on that card lets the task reach the host in later turns too; on Codex it turns the whole network on for the task, because Codex cannot limit it to one host. Anything outside the workspace repositories also comes to the chat: the card shows the command, files, or paths and the working directory. **Approve once** allows that single request. **Allow for this task** appears when the provider offers it. It covers similar requests until Orchestra restarts. When the card lists folders under **Allow for this task**, later turns of the task can write them without asking again. Approving one file never grants your home folder or the filesystem root. **Decline** refuses the request. When Codex offers no plain decline, the card says that declining stops the turn so you can reply with other instructions. Approved commands run with your local account's access. Orchestra declines requests it cannot show in full. A subagent's request appears on its task's card, naming the subagent, while the task's turn runs; after that turn it is declined with a note in the subagent's chat.
- Tasks saved by earlier versions keep their worktrees in the changes view. An old **Allow edits** request shows as a plain notice.
- A product question stays pending until the agent links your reply to it, which it can do even for a reply sent while it was working. Use **Mark resolved** on the question to clear it yourself.

## UI review scenario

Run `npm run workspace` without arguments to open the simulated scenario. It starts without a Codex connection and uses sample messages. The search investigation and its child stay marked as running for layout review. Use **Release notes** or **Weeknight dinner** to try archiving and restoring. Restart the server to reset the tasks, and use a fresh browser profile or port to start with default layout and drafts.

- Filter the session list to **Needs attention** and open **Release notes** to locate the pending question, then expand it in the session list to inspect the reviewer's read-only transcript.
- Open **Dashboard empty state** to see a **Git** note.
- Compare **Investigate slow search** and its running child with the completed **Weeknight dinner** task. Type an unsent draft, switch chats, and return to verify the draft is still there.
- Open **Review CSV export** from the **Failed** filter to inspect the error in the chat.
- Ask the **Orchestrator** something, type an unsent draft, collapse and expand each panel, focus one, and reload to check that the layout and drafts are retained.

## Recovery and usage

Closing the browser tab leaves the local server running. On restart, Orchestra restores tasks, their native children, and queued messages. Interrupted or uncertain work may require review before resuming. Archive a task from its conversation and restore it through **Archived**. Deleting an archived conversation does not delete its Git worktree.

Existing direct tasks and their native descendants are imported into a separate local task file on first launch. The previous workspace file remains available as a backup. Existing usage for those tasks carries forward into the new usage file.

The usage menu reports observed input, cached input, output and reasoning tokens for either engine, and how many turns were measured. It can export usage without prompts or credentials. Account quotas and billing are separate.
