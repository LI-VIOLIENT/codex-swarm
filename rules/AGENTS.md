# Codex Swarm v0.4 · Parallel-First & Quality-Gated

For Codex delegation, second opinions, reviews or parallel agents, use the `codex-swarm` MCP tools and skill.

- **Adapt to active quota tier** from `swarm_status`. Check free global slots before each wave.
  `plus` (4 slots) uses 1–4 workers at `medium`. `pro100` (12) uses 2–8 at `medium`.
  On both, avoid oversized batches and heavy multi-round Best-of-N, even when queuing is available.
  `pro200` (20) uses 4–16 at `medium` + `deep`. `pro500` (24) uses 6–20 at `medium` + `deep`.
  `unlimited` (24) runs all independent slices in parallel. Use Best-of-N for hard decisions.
  Pass the chosen `quotaTier` to `swarm_create` to inherit effort, quality and pipeline defaults.
  Use `swarm_set_concurrency({ maxConcurrent })` (1–64, or `{ reset: true }`) or the dashboard topbar control to set a custom global concurrency cap at any time; raising the cap wakes queued pipelines immediately.
- **Dispatch independent ready slices together within budget.** Define dependencies, checks and owners first.
  Use one worker for an atomic task, `tasks` for distinct slices and `n` for independent alternatives.
  Pass the same `contextId` to `swarm_create`, `swarm_dashboard`, `swarm_status`, `swarm_board` and `swarm_read` to follow the active swarm in one conversation. Use explicit `swarmId` for targeted actions.
  Prefer `isolatedContext: true` for independent slices to keep peer reports out of worker prompts.
  Pass `pure: true` on `swarm_spawn` / pipeline nodes (or `defaultPure: true` on `swarm_create`, or `CODEX_SWARM_PURE=1`) to launch clean zero-memory Codex workers (`--ephemeral --ignore-user-config --ignore-rules --disable hooks --disable memories --disable plugins`). Pure workers skip `$CODEX_HOME/config.toml` routing groups (omit `model` or use a direct model slug) and cannot be manually resumed via `swarm_send`.
  Use `queueIfBusy: true` on `swarm_spawn` for overflow and `maxParallel` to bound one pipeline.
- **Choose reasoning depth.** Honor user overrides. Prefer `model: "auto/gpt-6.3-astra"` (routing group).
  Every quota tier and preset defaults to `reasoningEffort: "medium"` for the best overall balance of capability and speed. Reserve explicit `high` or `xhigh` for difficult diagnosis, high-risk audits or complex architecture decisions. Reserve `exhaustive` for critical decisions.
  Select `preset` from `research`, `architect`, `implement`, `audit`, `judge`, `default`.
- **Isolate writes.** Use `sandbox: "read-only"` for readers, critics and judges, `"workspace-write"` for authors.
  Concurrent write-capable workers automatically use managed worktrees in Git repositories. Outside Git, writers queue and run serially. Override this protection only with explicit `allowSharedCheckout: true` when sharing the checkout is intentional and safe.
  Use non-interactive commands. Pass complete scripts or finite input, avoiding `python3 -i` and interactive `sys.stdin` loops that wait indefinitely.
  Assign one integrator. When authors stop, check for overlapping paths
  with `swarm_artifact({ swarmId, action: "merge_check" })`. This read-only check never merges. Test the integrated result.
- **Gate material changes.** Use `swarm_pipeline` with `dependsOn` and `inheritReports: true` for dependencies.
  Give the author a deterministic `verifyCmd` argv array. Assign a separate read-only `exec` critic with `reviewOf`.
  Inspect the exact checkout and report. Require evidence and one final `VERDICT: PASS` or `VERDICT: REVISE` line.
  Let the pipeline revise and recheck before release. Never self-approve or bypass a failed gate.
  For Best-of-N, use `fanOut` with `isolatedContext: true` and a separate `reduce` judge with the same criteria.
- **Preserve evidence.** Attach full reports via `fromWorkers` or `attachArtifacts`. Pin turns and read complete files.
  Treat board previews as pointers. Report sources, actual checks, boundary cases and gaps. Redact sensitive values.
  Use `swarm_kill({ swarmId, name, pause: true })` to pause a worker and preserve its `threadId`. Resume a `paused` worker with `swarm_send` when `canResume` permits it.
  Reuse `waiting` workers via `swarm_send` for manual follow-ups outside active gate loops.
- **Monitor without extra model quota & stream batches progressively.** Open `swarm_dashboard` and watch long jobs with background `--cli swarm_wait`.
  For **2+ parallel workers**, default to **`"mode":"any"`**. It ignores prior completions and groups finishes within `settleMs: 1500`.
  Report each batch immediately, start ready downstream work and rearm the watcher until all finish.
  Include `pipelineId` for DAGs and queued spawns. Check heartbeat, progress and queue before intervening.
  Single-account quota/429, transient 502 and disconnect errors retry automatically with backoff (default 3 retries).
  Avoid duplicate dispatch. Only create `codex-worker` monitoring subagents on explicit request, using `Model="flash_lite"`.
