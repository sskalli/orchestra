# Roadmap

## Working today

- Direct Codex and Claude sessions that read the whole workspace and native child transcripts.
- One `orchestra codex|claude` launcher with sign-in checks and automatic ports.
- Workspace folders that hold one repository, a monorepo, or several repositories; a task asks once on its first write to each repository, then has an agent-run worktree workflow and commit and push notes in the chat.
- Multi-repository workspaces in a three-panel workspace: an orchestrator chat, a session list (with a cards view), and the selected conversation, with status filters that show which tasks need attention.
- Persistent product questions, restart recovery, queueing, and observable token usage.
- A desktop app with a tray icon, attention badge and notifications, packaged for Linux.
- Strict type checking, unit and integration tests, and CI on Node 22 and 24.

See the [user guide](user-guide.md) for launch and recovery details.

## Next milestones

1. Refine the session list and conversation UX with several concurrent tasks and decisions.
2. Exercise live recovery across interrupted tasks, pending input, and usage limits.
3. Verify the native delegation and delivery behavior needed for larger workstreams.
4. Evaluate cross-workspace attention, roadmap dependencies, and GitLab intake.
5. Build and sign the macOS and Windows desktop packages.
6. Choose the engine per task within one workspace.
