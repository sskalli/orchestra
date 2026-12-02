# Orchestra product spec

Orchestra is a local workspace for working with multiple Codex or Claude tasks. Each launch uses one engine, and a user can run both side by side. Group related repos in a workspace. Start independent sessions from the map and use the inbox to find the tasks that need your attention.

## Workspace

The left dock shows task activity and opens the source conversation. The right dock shows the selected chat. Preserve drafts by task and keep the viewed area anchored as the docks resize or collapse.

Top-level tasks have large nodes. Native children appear on successive rings as smaller nodes. Main chats are green and each subagent gets a random color when it appears. Parent-child links are dotted white lines. A role the provider identifies is shown as a label, and node size stays tied to hierarchy. Hovering a node shows its whole project line. When a task needs attention that the user has not seen, the tab title counts it and the tab icon gets a yellow dot, which stays visible on a pinned tab. Archiving or deleting the open chat closes it. Hovering or selecting nodes reveals relevant links. Animate supported parent-child interactions on the map.

## Task sessions

A session can handle a general conversation, a read-only investigation, or work across any of the workspace's repositories, with no repository to pick when it starts. Keep planning, user decisions, changes, and follow-up in the same task chat. The session can delegate through its engine's subagents and report results from its children. Child chats are available for inspection. A queued message can be edited or deleted until it is sent; deleting a queued answer reopens its question. While the task is idle, the user can edit a message they sent: the conversation rewinds to before it, and the agent answers the edited message. Files on disk are not reverted.

A workspace folder can be one repository, a monorepo, or a plain folder holding several repositories. Every task can read all of them from the start. The first time a task writes to a repository, the user is asked once; allowing it for the task covers the whole repository, including its Git data, and the task never asks again for it. A task that may write nowhere yet stays offline. The agent applies a worktree workflow itself: a linked worktree and branch per change, with commits there and no pull requests. Show each commit, new branch, push, and published branch the task made in its chat, and leave out what Orchestra cannot attribute to it. Access outside the workspace repositories needs the user's approval, and one approval can cover a folder for the rest of the task instead of each command. Routine work inside the sandbox never asks: shell commands, tool caches such as npm's, and the writable repositories' Git remotes and package registries. Every approval says in plain words why it is needed, shows what the agent said before asking, which background agent asked, and where the command runs.

Persist open questions and task history. Make provider failures and interrupted work visible and allow the user to recover without losing the plan or transcript.
