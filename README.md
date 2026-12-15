# Orchestra

[![CI](https://github.com/sskalli/orchestra/actions/workflows/ci.yml/badge.svg)](https://github.com/sskalli/orchestra/actions/workflows/ci.yml)

Orchestra is a local workspace for running several Codex or Claude Code sessions at once across one or more Git repositories. Each session is a chat with a coding agent: you plan with it, answer its questions, approve the access it asks for, and review the changes it makes. An orchestrator chat keeps track of the other sessions and tells you which ones are waiting for you.

![The Orchestra workspace: the orchestrator chat, the session list, and a session waiting for an answer](docs/images/workspace.png)

## What it does

- **Many sessions, one place.** A session list shows what each agent is doing, which ones need an answer or an approval, and how many tokens they used. Unseen requests show in the tab title, or as a badge and notification in the desktop app.
- **Safe by default.** Agents read every workspace folder but write nothing until you allow it. The first write to a repository, any network host, and anything outside the sandbox come to the chat as an approval card that says why it is asked.
- **Your Git workflow.** Agents work on their own branch in a linked worktree and commit there. Orchestra posts each commit, branch and push in the chat and shows the task's changes beside it. You merge.
- **Survives restarts.** Tasks, queued messages, open questions and pending work are saved, and interrupted turns are reported instead of silently resent.
- **Two engines.** Codex runs through the Codex App Server. Claude Code runs through the Claude Agent SDK, adapted to the same protocol, so the workspace treats both the same way.

## How it works

A local Node.js server owns the workspace: the repositories, each task's history and permissions, and the connection to the engine. It streams snapshots to a React interface over server-sent events and takes commands back over HTTP. The desktop app is an Electron window around the same server. The [architecture](docs/architecture.md) document describes the design in detail.

```mermaid
flowchart LR
  subgraph Client["Browser or Electron window"]
    UI["React workspace<br/>src/web"]
  end
  subgraph Server["Local Node.js server · src/server"]
    HTTP["HTTP + SSE<br/>main.ts"]
    Runtime["Workspace runtime<br/>runtime/"]
    Store[("Saved tasks and usage<br/>storage/")]
    Git["Git tracking and diffs<br/>git/"]
  end
  subgraph Engines["Engines · src/server/engines"]
    Codex["Codex App Server"]
    Claude["Claude Agent SDK<br/>adapted to the same protocol"]
  end
  UI -->|commands over HTTP| HTTP
  HTTP -->|snapshots over SSE| UI
  HTTP <--> Runtime
  Runtime <--> Store
  Runtime <--> Git
  Runtime <-->|threads, turns, approvals| Codex
  Runtime <-->|threads, turns, approvals| Claude
```

Built with TypeScript (run directly by Node 22+), React 19, esbuild, Electron, the Claude Agent SDK and the Codex App Server protocol.

## Install

Install Node.js **22.18 or newer**, then run these commands from the Orchestra repository.

```bash
npm ci
npm link        # makes the `orchestra` command available everywhere
```

## Launch

```bash
orchestra codex  ~/dev/app                  # Codex with your ChatGPT sign-in
orchestra claude ~/dev/app                  # Claude Code with your Claude sign-in
orchestra codex:myprovider ~/dev/app        # Codex with a provider from ~/.codex/config.toml
orchestra claude --project app=~/dev/app --project api=~/dev/api
orchestra demo                              # sample tasks, no sign-in needed
orchestra claude ~/dev/app --desktop        # the same workspace in the desktop app
```

Without a path, Orchestra opens the Git repository in the current directory. Each launch checks the sign-in first and offers to run `codex login` or `claude auth login` for you. Codex is found on your `PATH` or in the ChatGPT desktop app, so `CODEX_BIN` is only needed for other locations.

Codex starts on port 4317 and Claude on 4327, and each moves to the next free port, so you can keep both open in separate tabs. Each engine keeps its own saved tasks for the same repositories. `npm run orchestra -- claude ~/dev/app` works without `npm link`.

Use **+** in the Sessions panel to start a session, and write its first message. A session reads every workspace folder and asks once before it first writes to a repository. It then works in its own worktrees, runs the agreed checks, and shows its changes beside the chat. You merge changes yourself.

Read the [user guide](docs/user-guide.md) for configuration and recovery behavior.

## Development

```bash
npm run check       # type check, import boundaries, build and tests
npm run workspace   # the demo workspace, no sign-in needed
```

### Project layout

```
src/
  server/      Node: HTTP server, workspace runtime, engines, Git tracking, storage
  shared/      types and pure helpers used by both the server and the browser
  web/         React client: components by feature, hooks, API calls, browser state
  cli/         the `orchestra` launcher
  desktop/     Electron shell
scripts/       web build and import boundary check
assets/icons/  browser and desktop icons
tests/         server/, shared/ and web/ tests
docs/          architecture, product spec, user guide and roadmap
```

Browser and shared code never import server modules or Node built-ins; `npm run check:boundaries` enforces this in CI.

CI runs the same checks on Node 22 and 24 for every pull request.

See the [product spec](docs/product.md), [architecture](docs/architecture.md) and [roadmap](docs/roadmap.md) for product behavior, design and remaining work.

## License

MIT. See [LICENSE](LICENSE).
