# Codex Swarm v0.5

For Codex delegation, independent verification, or parallel work, use the `codex-swarm` MCP tools (`codex_swarm`, `codex_worker_add`, `codex_worker_control`, `codex_swarm_ops`, `codex_post_message`, `codex_read_board`, `codex_swarm_wait`, `codex_swarm_dashboard`) and load the `codex-swarm` skill for multi-worker runs.

## Sizing and workspaces
- **Do not do the technical work yourself**: once a Codex swarm is active, delegate code edits, investigations, builds, tests, Docker/Unity verifications, and review fixes to Codex workers. Your job as coordinator is to split work, brief workers, judge results, integrate worktrees, and report to the user.
- Check `codex_swarm{action:"status"}` for active quota tier slots (`plus`: 4, `pro100`: 12, `pro200`: 20, `pro500`/`unlimited`: 24); switch with `codex_swarm{action:"set_tier", tier}` or the dashboard. Overflow queues in the global FIFO slot pool.
- Name the swarm (`codex_swarm{action:"title"}`), and assign disjoint file ownership via `codex_worker_add`.
- Omit `model` to inherit `~/.codex/config.toml` unless the user specifies one.
- On quota or capacity failures, hot-swap a `waiting`/`stopped` worker with `codex_worker_control{action:"model"}` (preserving history) instead of killing it. Use `fork:"<worker>"` on `codex_worker_add` to branch a worker's warm thread context.
- Default `workspace:"inherit"` sets `sandbox:"read-only"` (readers, verifiers; pass `sandbox:"workspace-write"` for disjoint-file edits).
- Use `workspace:"worktree"` (alias `"share"`, defaults `sandbox:"workspace-write"`) when 2+ parallel authors touch overlapping files or locked builds/VCS.
- When a build/test worker needs host Unix sockets (Docker/OrbStack, Unity UPM, local daemons) or network access blocked by `workspace-write` (`EPERM`), do **not** fall back to running those checks yourself on the host — add a dedicated verification worker with `sandbox:"danger-full-access"` inside the swarm.
- Land managed worktrees before `kill` (which deletes them permanently): wait until authors are `waiting`/`stopped`, run `codex_swarm_ops{action:"merge_check"}`, preview with `codex_swarm_ops{action:"integrate", dryRun:true}`, then apply `codex_swarm_ops{action:"integrate"}` and run combined tests via a worker.

## Board, waiting, and completion
- Treat `@name`, `@prefix`, `@#channel`, and `@all` as wakeup doorbells, never CCs. Cite prior posts by `#seq` instead of copy-pasting reports.
- Split 8+ workers or 2+ independent areas into area channels (`codex_swarm_ops{action:"channel", op:"create"}`) and keep `main` for cross-area asks and final results.
- Workers collaborate in-process via `dynamicTools` (`post_message`, `read_board`, scoped `swarm`). If a worker finishes a turn in plain text without calling `post_message`, the runtime auto-posts its final answer (`autoPosted: true`, prefixing `@<addedBy> ` when unaddressed).
- Open `codex_swarm_dashboard` for live visibility. Park with event-driven `codex_swarm_wait{since}` (or one background `--cli codex_swarm_wait` for long runs) rather than polling `codex_read_board`.
- Act promptly on `@coordinator [stall]` alerts from the zero-token server monitor without replying to `monitor`.
- When the job is done, post `[done] <summary>` with no `@mentions` via `codex_post_message` so the swarm marks completion and the monitor goes dormant.
