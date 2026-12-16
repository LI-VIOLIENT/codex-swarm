# Codex Swarm v0.4.0

Codex Swarm is an Antigravity plugin for running local OpenAI Codex CLI workers in parallel. Split work across independent workers, verify changes with a project command and have a separate critic review the exact revision before dependent work starts. Follow every swarm in the **Global Fleet** dashboard.

## What's new in v0.4.0

- **Parallel-first dispatch.** Launch ready slices together within your quota profile. Queue overflow with `queueIfBusy: true` and set `maxParallel` per pipeline.
- **Deep role presets.** Choose `research`, `architect`, `implement`, `audit`, `judge` or `default`. Set the quality profile independently of model, reasoning effort and permissions.
- **Quality gates.** A failed `verifyCmd` can send test output back to the author. A separate `reviewOf` critic can request a revision and check it again before downstream work proceeds.
- **Best-of-N.** Use `fanOut` for independent candidates and `reduce` for a judge that compares the full reports against shared criteria.
- **Worktree checks.** Compare managed checkouts for overlapping paths with `merge_check` and optionally export tracked patches. Integration stays under your control.
- **Recovery and observability.** Automatic retries use backoff with jitter for transient quota, gateway and connection failures. The dashboard surfaces queues, stalled workers, retries, verification, review rounds and possible worktree conflicts.

## Install

Use Node.js 20 or later, an authenticated `codex` CLI and Antigravity. Managed worktrees require Git and a repository with a `HEAD` commit. The server has no external npm runtime dependencies. The dashboard ships prebuilt.

```bash
codex login status
agy plugin install https://github.com/LI-VIOLIENT/codex-swarm
```

Alternatively, run `/plugin install https://github.com/LI-VIOLIENT/codex-swarm` in Antigravity or clone the repository into the global plugins directory.

```bash
git clone https://github.com/LI-VIOLIENT/codex-swarm.git ~/.gemini/config/plugins/codex-swarm
```

## Quota Tier Profiles

**Pick a profile beside the concurrency meter in the dashboard.** Plus, Pro and Unlimited are local scheduling presets. You choose the budget. The plugin does not read your subscription or measure remaining account quota.

| Profile | Tier ID | Shared slots | Suggested workers per wave | Reasoning / quality | Best-of-N |
| --- | --- | ---: | --- | --- | --- |
| Plus $20 | `plus` | 4 | 1–4 | `medium` / `standard` | Skip |
| Pro $100 | `pro100` | 12 | 2–8 | `medium` / `standard` | Skip |
| Pro $200 | `pro200` | 20 | 4–16 | `medium` / `deep` | Small comparisons |
| Pro $500 | `pro500` | 24 | 6–20 | `medium` / `deep` | Parallel alternatives |
| Unlimited (default) | `unlimited` | 24 | All independent work up to 24 | `medium` / `deep` | Use for hard decisions |

Every quota tier and preset defaults to `reasoningEffort: "medium"` for the best overall balance of capability and speed. Reserve explicit `high` or `xhigh` for difficult diagnosis, high-risk audits or complex architecture decisions.

To save a profile in one command, run this from the plugin root. Replace `pro200` with any tier ID above.

```bash
node server/mcp-server.mjs --cli set_tier '{"tier":"pro200"}'
```

The dashboard and CLI share `settings.json` in the data directory. The server environment variable `CODEX_SWARM_TIER` takes precedence. For example, set `CODEX_SWARM_TIER=plus` to pin Plus. Changes made while pinned take effect after you remove the variable and restart the server. Check `swarm_status({ listAll: true })` for the active tier and actual slot count.

For a single job, pass `swarm_create({ title: "Parser design", cwd: "<absolute-project-root>", quotaTier: "pro200" })`. The swarm inherits the profile's reasoning, quality and pipeline defaults. Explicit values take precedence. The shared slot limit stays global. Omitting `quotaTier` keeps the default effort at `medium`. See the [profile matrix](skills/codex-swarm/SKILL.md#adapt-to-the-active-quota-tier) for verification and review budgets.

## Try a read-only comparison

On Pro $200 or above, try this comparison in Antigravity. On Plus or Pro $100, start with a single design and an independent review.

> Have three Codex workers independently design a fix for truncated records in the parser. Keep the repository read-only. Have a separate judge compare compatibility, memory use and regression coverage. Show me the dashboard and the evidence for the recommendation.

For direct MCP calls, start with `swarm_create`. Replace `<absolute-project-root>` with the project directory. Choose the tier and a model or routing group available in your local configuration.

```json
{
  "title": "Parser design",
  "cwd": "<absolute-project-root>",
  "defaultModel": "auto/gpt-6.3-astra",
  "quotaTier": "pro200"
}
```

Pass the same `contextId` to `swarm_create`, `swarm_dashboard`, `swarm_status`, `swarm_board` and `swarm_read` to follow the active swarm in one conversation. Use explicit `swarmId` for targeted actions. Replace `<id>` below and call `swarm_pipeline`.

```json
{
  "swarmId": "<id>", "action": "create", "name": "compare-designs", "maxParallel": 3,
  "fanOut": {
    "prefix": "design", "n": 3, "preset": "architect", "reasoningEffort": "medium",
    "sandbox": "read-only", "isolatedContext": true,
    "brief": "Design a fix for truncated records. Address compatibility, memory use and regression tests. Cite source locations."
  },
  "reduce": {
    "id": "judge", "preset": "judge", "reasoningEffort": "medium", "qualityProfile": "exhaustive",
    "sandbox": "read-only", "inheritReports": true,
    "brief": "Compare the complete reports on compatibility, memory use and tests. Verify the deciding claim. Name a winning revision or reject all."
  }
}
```

Prefer `isolatedContext: true` for independent slices. It hides other workers' report posts from candidate prompts. The judge receives the upstream reports. Use explicit `nodes` instead of `fanOut` and `reduce` when you need a custom dependency graph or a blocking review gate.

## From implementation to approval

1. **Assign ownership.** Use `tasks` for distinct work and `n` for copies of the same brief. Concurrent write-capable workers automatically use managed worktrees in Git repositories. Outside Git, writers queue and run serially. Override this protection only with explicit `allowSharedCheckout: true` when sharing the checkout is intentional and safe. Managed worktrees start at `HEAD`. Account for uncommitted changes separately.
2. **Verify the author.** Set a pipeline node's `verifyCmd` to a trusted argument array such as `["node", "--test"]`. The runner executes it directly outside the worker sandbox. Use non-interactive commands. Pass complete scripts or finite input, avoiding `python3 -i` and interactive `sys.stdin` loops that wait indefinitely. Use a managed checkout for isolated verification. `maxRevisions` limits fixes after failed or timed-out checks.
3. **Gate the revision.** Add a separate read-only `audit` node with `reviewOf` set to the author's node ID. The author waits in `awaiting_review` while the critic checks the candidate. A report ending in `VERDICT: PASS` releases dependents. `VERDICT: REVISE` returns findings to the author if rounds remain. `maxReviewRounds` includes the first review. Invalid verdicts and exhausted gates block dependents while independent branches continue.
4. **Integrate and retest.** Once the authors stop, call `swarm_artifact({ swarmId, action: "merge_check" })` for two or more managed worktrees. The check leaves Git untouched. Disjoint paths can still interact. Optional `emitPatches: true` excludes untracked files, so transfer those separately. Have one integrator reconcile changes and run the combined test suite.

See the [orchestration guide](skills/codex-swarm/SKILL.md) for complete gate and queue examples, role selection, evidence handoff and recovery procedures.

## Watch a running swarm

Open `swarm_dashboard` in the Antigravity side pane or sidebar. Global Fleet shows slot usage and work that needs attention. Select a worker or pipeline node to inspect its turn, commands, report, errors and Git snapshot. Compare heartbeat and last progress before stopping a quiet worker.

The dashboard follows the current conversation or the global default when no context is supplied. Choosing a swarm from the dropdown or Fleet pins it. Select **回到当前对话** to follow the conversation again.

Use `swarm_kill({ swarmId, name, pause: true })` to pause a worker and preserve its `threadId`. Resume a `paused` worker with `swarm_send` when `canResume` permits it.

For two or more parallel workers, use `"mode":"any"` to report results in batches. From the plugin root, run one background watcher at a time. Replace the IDs and names below. Use `pipelineId` for DAGs and queued `swarm_spawn` calls.

```bash
node server/mcp-server.mjs --cli swarm_wait '{"swarmId":"<id>","pipelineId":"<pipe-id>","mode":"any","timeoutSec":1800}'
```

For three directly spawned workers, watch their roster names instead.

```bash
node server/mcp-server.mjs --cli swarm_wait '{"swarmId":"<id>","names":["trace-1","trace-2","trace-3"],"mode":"any","timeoutSec":1800}'
```

By default, `any` ignores prior completions and groups finishes within 1.5 seconds. If `trace-1` and `trace-2` finish together, report both results immediately, start any newly ready work and repeat the wait with `"names":["trace-3"]`. For a pipeline, reuse its ID after each batch until the pipeline finishes.

The dashboard and background wait use no extra Antigravity model quota. Codex work, including revisions, still consumes quota. A timeout ends the wait and leaves work running. Native `codex-worker` subagent cards are opt-in.

| Setting | Behavior |
| --- | --- |
| `CODEX_SWARM_TIER` | Override the saved global profile with a tier ID. |
| `CODEX_SWARM_MAX_CONCURRENT` | Override the profile's shared slot count with a positive integer, capped at 24. |
| `CODEX_SWARM_MAX_RETRIES` | Default 3 retries for transient errors such as single-account quota limits, 429, 502 and stream disconnects. Set to 0 to disable. |
| `CODEX_SWARM_DATA_DIR` | Override `.data/`. Use the same directory for the MCP server and CLI watcher. |

## MCP tools

| Tool | Purpose |
| --- | --- |
| `swarm_create` | Create a swarm and set its directory, context, `quotaTier` and execution defaults. |
| `swarm_spawn` | Launch a worker, parallel tasks or candidates. Queue overflow with `queueIfBusy`. |
| `swarm_send` | Resume an eligible waiting or paused worker with feedback and pinned attachments. |
| `swarm_status` | Inspect the active tier, global capacity and roster or list all swarms with `listAll: true`. |
| `swarm_wait` | Wait for workers or a pipeline for up to 145 seconds over MCP or 3600 seconds via CLI. |
| `swarm_board` | Read messages or post decisions and targeted notes. |
| `swarm_read` | Read `last`, `events`, `stderr`, `prompt`, `handoff`, `git`, `verify`, `verify-stdout` or `verify-stderr` for a turn. |
| `swarm_artifact` | `publish`, `list` or `read` artifacts, or run `merge_check` on managed worktrees. |
| `swarm_pipeline` | `create`, inspect `status`, `cancel` or `retry` durable pipelines. |
| `swarm_kill` | Stop a worker or all active workers. Use `pause: true` for a resumable pause. |
| `swarm_dashboard` | Open or refresh the live MCP App dashboard. |

### Evidence and local data

Completed reports are stored as immutable SHA-256 objects with per-turn handoff manifests. Pass `fromWorkers` or `attachArtifacts` to share complete evidence across workers and swarms. Board previews may be truncated. Use `offsetBytes` and `maxBytes` for UTF-8-safe pagination of large reports.

The local data directory can contain prompts, logs, reports, source files and managed checkouts. Keep it private and out of version control. Review exported patches and logs before sharing.

## Development

Run these commands from the repository root. Only dashboard development needs npm dependencies.

```bash
(cd ui && npm install && npm run build)
for f in server/*.mjs; do node --check "$f" || exit 1; done
node --experimental-vm-modules tests/smoke.test.mjs
node --experimental-vm-modules --test tests/v05-ui.test.mjs
```

| Location | Responsibility |
| --- | --- |
| `plugin.json`, `mcp_config.json` | Plugin metadata and MCP registration |
| `server/mcp-server.mjs`, `server/swarm-core.mjs` | MCP and CLI tools, workers, shared capacity and fleet snapshots |
| `server/quota-tiers.mjs` | Quota profiles, environment overrides and saved settings |
| `server/pipeline.mjs`, `server/worker-runner.mjs` | Scheduling, quality gates, turn execution and retry handling |
| `server/prompt-presets.mjs`, `server/verify.mjs` | Role instructions, verdict parsing and verification commands |
| `server/artifacts.mjs`, `server/git-state.mjs`, `server/merge-check.mjs` | Immutable evidence, Git snapshots and worktree comparison |
| `ui/src/`, `ui/build.mjs`, `ui/dist/dashboard.html` | Dashboard sources, bundler and prebuilt app |
| `rules/AGENTS.md`, `skills/codex-swarm/`, `agents/codex-worker.md` | Routing policy, orchestration guide and optional native bridge |
| `tests/smoke.test.mjs` | Isolated checks with a mock Codex CLI |

## License

[MIT](./LICENSE)
