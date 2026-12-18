# Codex Swarm v0.5

For Codex delegation, independent verification, or parallel work, use the 5 `codex-swarm` MCP tools (`swarm`, `post_message`, `read_board`, `swarm_wait`, `swarm_dashboard`) and load the `codex-swarm` skill for multi-worker runs.

## Sizing and workspaces
- Check `swarm{action:"status"}` for active quota tier slots (`plus`: 4, `pro100`: 12, `pro200`: 20, `pro500`/`unlimited`: 24); switch with `swarm{action:"set_tier", tier}` or the dashboard. Overflow queues in the global FIFO slot pool.
- Size to genuine parallelism: handle small sequential edits yourself, name the swarm (`swarm{action:"title"}`), and assign disjoint file ownership via `swarm{action:"add"}`.
- Omit `model` to inherit `~/.codex/config.toml` unless the user specifies one.
- On quota or capacity failures, hot-swap a `waiting`/`stopped` worker with `swarm{action:"model"}` (preserving history) instead of killing it. Use `fork:"<worker>"` on `add` to branch a worker's warm thread context.
- Default `workspace:"inherit"` sets `sandbox:"read-only"` (readers, verifiers; pass `sandbox:"workspace-write"` for disjoint-file edits).
- Use `workspace:"worktree"` (alias `"share"`, defaults `sandbox:"workspace-write"`) when 2+ parallel authors touch overlapping files or locked builds/VCS.
- Land managed worktrees before `kill` (which deletes them permanently): wait until authors are `waiting`/`stopped`, run `swarm{action:"merge_check"}`, preview with `swarm{action:"integrate", dryRun:true}`, then apply `swarm{action:"integrate"}` and run combined tests.

## Board, waiting, and completion
- Treat `@name`, `@prefix`, `@#channel`, and `@all` as wakeup doorbells, never CCs. Cite prior posts by `#seq` instead of copy-pasting reports.
- Split 8+ workers or 2+ independent areas into area channels (`swarm{action:"channel", op:"create"}`) and keep `main` for cross-area asks and final results.
- Workers collaborate in-process via `dynamicTools` (`post_message`, `read_board`, scoped `swarm`). If a worker finishes a turn in plain text without calling `post_message`, the runtime auto-posts its final answer (`autoPosted: true`, prefixing `@<addedBy> ` when unaddressed).
- Open `swarm_dashboard` for live visibility. Park with event-driven `swarm_wait{since}` (or one background `--cli swarm_wait` for long runs) rather than polling `read_board`.
- Act promptly on `@coordinator [stall]` alerts from the zero-token server monitor without replying to `monitor`.
- When the job is done, post `[done] <summary>` with no `@mentions` so the swarm marks completion and the monitor goes dormant.
