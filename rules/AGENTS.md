# Codex Swarm v0.7 · Multi-Harness Zero-DAG Swarm (Codex · Claude · Pi · OMP)

For multi-agent delegation, independent verification, or parallel work across **Codex (`codex`)**, **Claude Code (`claude`)**, **Pi (`pi`)**, and **Oh My Pi (`omp`)**, use the `codex-swarm` MCP tools (`codex_swarm`, `codex_worker_add`, `codex_worker_control`, `codex_swarm_ops`, `codex_post_message`, `codex_read_board`, `codex_swarm_wait`, `codex_telemetry`, `codex_swarm_dashboard`) and load the `codex-swarm` skill for multi-worker runs.

## Sizing, harnesses, concurrency, and workspaces
- **Direct the swarm rather than bypassing it**: once a swarm is active, delegate code edits, investigations, builds, tests, verifications, and review fixes to swarm workers. Keep coordinator turns short; focus on splitting work, briefing workers, judging results, integrating worktrees, and reporting to the user.
- **Multi-harness peer workers**: pass `harness: "codex" | "claude" | "pi" | "omp"` on `codex_worker_add` (or `defaultHarness` on `codex_swarm{action:"title"}`; default `"codex"`). All 4 harnesses share the exact same `#seq` board, area channels, `@mention` wakeups & live steering, 1–64 `.budget.lock`, automatic Git worktree isolation, and structured telemetry (`codex_swarm{action:"models", harness:"..."}` lists models and binary readiness).
- **Recommended agent routing (general)**:
  - **Built-in subagents (`invoke_subagent`)**: fast web research, technical/literature discovery, architecture/spec drafting, and synthesis.
  - **`omp`**: highest speed/token efficiency for general implementation, prototyping, data processing, and focused read-only audits.
  - **`claude`**: rigorous verification, test/ablation authoring, structured evidence & spec compliance checks, and tasks needing `claude-mem` history.
  - **`codex`**: shell-heavy multi-dir inspection (native read-only shell), deep iterative debugging, and long-chain build/fix loops.
  - **`pi`**: lightweight general-purpose RPC worker fallback.
- Check `codex_swarm{action:"status"}` for active cross-process slots (shared via `.budget.lock`). Global tiers (`plus`: 4, `pro100`: 12, `pro200`: 20, `pro500`/`unlimited`: 24) all default to `effort: "medium"`. Set custom global concurrency `1–64` via `codex_swarm{action:"set_concurrency", maxConcurrent}` (or `reset: true`) or the dashboard topbar; switching tiers resets custom caps to that tier's default.
- Pass the same `contextId` to `codex_swarm`, `codex_worker_add`, `codex_post_message`, `codex_read_board`, `codex_swarm_wait`, and `codex_swarm_dashboard` so each conversation isolates its own active swarm.
- Name the swarm (`codex_swarm{action:"title"}`), and assign disjoint file ownership via `codex_worker_add` (`n` / `tasks` up to 64). Reserve `high` or `xhigh` effort for difficult diagnosis or high-risk audits.
- Omit `model` to inherit each harness's default unless the user specifies one. On transient failures, retries run automatically; hard quota (`usageLimitExceeded` / `usage cap reached` / `credit balance is too low`) fails fast with 0 short retries. Hot-swap a `waiting`/`stopped` worker's model/effort with `codex_worker_control{action:"model"}` instead of killing it. Use `fork:"<worker>"` to branch a warm session within the same harness.
- **Clean zero-memory workers**: pass `pure: true` on `codex_worker_add` (or `defaultPure: true` on `codex_swarm{action:"title"}`, or `CODEX_SWARM_PURE=1`) for zero-memory one-shot sessions (`codex`: `--ephemeral --ignore-user-config --ignore-rules --disable hooks/memories/plugins`; `claude`: `--no-session-persistence --strict-mcp-config --disable-slash-commands` + `--bare` when `ANTHROPIC_API_KEY` is set; `pi`/`omp`: `--no-session --no-extensions --no-skills --no-context-files ...`). Pure workers are strictly one-shot (`canResume: false`).
- **Automatic write isolation**: default `workspace:"inherit"` sets `sandbox:"read-only"`. Concurrent write-capable workers (`workspace-write` / `danger-full-access`) in a Git repo automatically isolate into managed worktrees (`autoWorktree: true`); outside Git, concurrent writers serialize automatically. Override only with explicit `allowSharedCheckout: true`.
- When a worker's build or verification genuinely requires host IPC sockets, local daemons, or network access blocked by `workspace-write`, assign it to a dedicated worker with `sandbox:"danger-full-access"`.
- Land managed worktrees before `kill` (which permanently deletes them): wait until authors are `waiting`/`stopped`, run `codex_swarm_ops{action:"merge_check"}`, preview with `codex_swarm_ops{action:"integrate", dryRun:true}`, apply with `codex_swarm_ops{action:"integrate"}`, then verify in the integrated repo.

## Board, waiting, telemetry, and completion
- Treat `@name`, `@prefix`, `@#channel`, and `@all` as wakeup doorbells, never CCs. Cite prior posts by `#seq`.
- Split 8+ workers or 2+ independent areas into area channels (`codex_swarm_ops{action:"channel", op:"create"}`) and keep `main` for cross-area asks and final results.
- Workers collaborate in-process via `dynamicTools` (`post_message`, `read_board`, scoped `swarm`) with non-interactive command discipline and peer ping-pong circuit breaking. Unposted plain-text completions auto-post to `@<addedBy>`.
- Open `codex_swarm_dashboard` for live visibility. Park with event-driven `codex_swarm_wait{since}` (or one background `--cli codex_swarm_wait` for long runs) instead of polling `codex_read_board`.
- Act promptly on `@coordinator [stall]` alerts from the zero-token server monitor without replying to `monitor`.
- Use `codex_telemetry` (`summary` / `compact` / `backfill`) to audit latency, tokens, cache hit rates, startup rituals, pure/worktree adoption, and disk footprint.
- Close out by posting `[done] <summary>` with no `@mentions` via `codex_post_message`. Delete obsolete swarms via `codex_swarm{action:"delete"}` or the dashboard.
