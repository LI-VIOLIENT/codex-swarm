# Codex Swarm v0.6

Codex Swarm is an Antigravity plugin for orchestrating parallel local OpenAI Codex CLI workers using a **Zero-DAG native-swarm architecture** over a persistent `codex app-server` v2 process — combined with **pure zero-memory `codex exec` mode**, **cross-process 1–64 concurrency control**, **automatic Git worktree write isolation & atomic integration**, **hard-quota fail-fast**, **structured telemetry + gzip log archiving**, and a **session-bound live dashboard**.

## Key Features

- **Persistent `codex app-server` v2 engine**: Fast warm thread multiplexing, live `item/agentMessage/delta` streaming, `turn/steer` mid-turn steering, `turn/interrupt`, warm `thread/fork`, `thread/resume` model/effort hot-swap, and live `account/rateLimits/read`.
- **Clean zero-memory `pure: true` mode**: Launches `codex exec --ephemeral --ignore-user-config --ignore-rules --disable hooks --disable memories --disable plugins` for blind audits and zero-contamination runs.
- **Zero-DAG `#seq` board, area channels, and `dynamicTools`**: Workers communicate directly via `post_message`, `read_board`, and scoped `swarm` tools with `@name`/`@group`/`@#channel`/`@all` wakeup routing, zero-token 5-case stall detection, and a peer ping-pong circuit breaker.
- **Cross-process concurrency & automatic write isolation**: Atomic `.budget.lock` slot pool supporting 1–64 custom concurrency caps (Plan A tier alignment), default `medium` reasoning effort across all tiers, automatic managed Git worktrees for concurrent writers, automatic non-Git directory writer serialization, and pre-flight checked `merge_check` + `integrate` (`patch` / `merge`).
- **Production observability**: Hard-quota (`usageLimitExceeded`) 0-retry fail-fast, daily structured turn/ops telemetry ledgers (`.data/telemetry/`), transparent `.jsonl.gz` archiving, and `codex_telemetry`.
- **Session-bound Dashboard**: Strict `contextId` auto/pinned binding, Global Fleet view, inline 1–64 concurrency control, Master-Detail Agent conversation stream with persistent step folds (`openFolds`), independent Model & Effort selectors, channel-filtered Board, and 2-click swarm deletion.

## Quick Verification

```bash
cd ui && npm run build
node --experimental-vm-modules --test tests/v06.test.mjs
```
