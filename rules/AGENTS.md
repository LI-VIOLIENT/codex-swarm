# Codex Swarm Plugin Routing (v0.3)

When the user asks to delegate work to Codex, get a second opinion / code review from Codex, or run multiple Codex agents in parallel:
- **Default to 1 Codex worker** for normal tasks, and reuse `waiting` workers via `swarm_send` for follow-ups instead of spawning new ones. Only run multiple workers (typically 2–4) when tasks split cleanly or the user explicitly asks for parallelism.
- **Hard concurrency cap**: At most **24** Codex workers may run concurrently across all swarms (enforced in `swarm-core.mjs`).
- **Always pass explicit `swarmId`** (and optionally `contextId`) on every call after `swarm_create` so parallel Antigravity conversations never collide on global `active.json`.
- **Zero-loss handoff between stages**:
  - Never copy-paste truncated board summaries to downstream workers. Pass `fromWorkers: ["upstream"]` (or `{ swarmId, name, turn }`) and/or `attachArtifacts` to `swarm_spawn` / `swarm_send` so downstream Codex workers receive exact immutable artifact paths + SHA-256 checksums.
  - For multi-stage dependent workflows (e.g. research → implement → verify), use `swarm_pipeline` (`dependsOn` + `inheritReports: true`) so stages auto-advance with lossless handoff.
  - Use `swarm_artifact` (`list` / `read` with UTF-8-safe `offsetBytes` pagination / `publish`) or `swarm_read` (`offsetBytes`) to read complete large reports without truncation.
- **Zero-quota monitoring & wakeup (default)**:
  - Use the `codex-swarm` MCP tools (`swarm_create`, `swarm_spawn`, `swarm_send`, `swarm_status`, `swarm_board`, `swarm_read`, `swarm_artifact`, `swarm_pipeline`, `swarm_kill`, `swarm_dashboard`) directly.
  - Call `swarm_dashboard` after spawning workers (or when the user wants to watch progress) to show live progress (including the **Global Fleet** view across all active swarms) in Antigravity's **Codex Swarm** side pane (0 Antigravity model tokens).
  - For tasks running longer than ~60s, prefer a **background `run_command` watcher** (`WaitMsBeforeAsync: 500`) running `node "$HOME/.gemini/config/plugins/codex-swarm/server/mcp-server.mjs" --cli swarm_wait '{"swarmId":"<id>","timeoutSec":1800}'` (or with `"pipelineId":"<pipeId>"` for multi-stage DAGs) — Antigravity wakes you automatically when Codex finishes with **0 extra Antigravity model quota**.
- **Do NOT spawn `codex-worker` subagents by default** just to monitor Codex. Only call `invoke_subagent(TypeName="codex-worker", Model="flash_lite", ...)` if the user explicitly asks for native Subagents-pane cards, and always use `Model="flash_lite"`.
- Default to `sandbox: "read-only"` for inspection/review workers; use `sandbox: "workspace-write"` (plus `worktree: true` — plugin-managed Git worktree with tracked branch & diff snapshot — when 2+ authors edit concurrently) for implementation workers.
- Read the `codex-swarm` skill (`SKILL.md`) for full swarm orchestration patterns.
