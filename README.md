# Codex Swarm v0.7

Codex Swarm is an Antigravity plugin for orchestrating parallel local peer workers across **Codex (`codex`)**, **Claude Code (`claude`)**, **Pi (`pi`)**, **Oh My Pi (`omp`)**, and **DeepSeek Harness (`dsh`)** using a **Zero-DAG native-swarm architecture** — combining a shared `#seq` board & local Unix-socket **Board Bridge**, **pure zero-memory mode**, **cross-process 1–64 concurrency control**, **automatic Git worktree write isolation & atomic integration**, **hard-quota fail-fast**, **structured telemetry + gzip log archiving**, and a **session-bound live dashboard**.

## Key Features

- **Multi-harness peer workers (`harness: "codex" | "claude" | "pi" | "omp" | "dsh"`)**:
  - `codex`: persistent `codex app-server` v2 with in-process `dynamicTools` + `codex exec` pure mode.
  - `claude`: `claude -p --input-format stream-json --output-format stream-json` with local stdio MCP Board Bridge (`post_message`, `read_board`, `swarm`), live stdin steering, `--resume`/`--fork-session`, and pure mode.
  - `pi` & `omp`: persistent JSONL RPC (`pi --mode rpc` / `omp --mode=rpc --no-ui`) with shared `-e pi-board-ext.mjs` native board tools, live `steer`/`abort`, session forking, and pure mode.
  - `dsh`: `dsh --profile headless --json --approval-policy never` with `--patch` overlay (`@deepseek-ai/dsh-mcp-client` Board Bridge + `agent-default-model`), `--permission-mode` / `--add-dir` worktree support, `--session-id` resume, and pure mode.
- **Clean zero-memory `pure: true` mode**: Zero-memory one-shot sessions across all 5 harnesses for blind audits and zero-contamination runs.
- **Personal custom rules (`rules/AGENTS.local.md`)**: Gitignored machine-local overrides (`trigger: always_on`, preserved across plugin updates), managed via `codex_rules` or the Dashboard's「自定义规则」editor, with optional `## Worker Rules` / `## Worker 规则` injection for non-pure workers (never pure workers).
- **Zero-DAG `#seq` board, area channels, and Board Bridge**: Workers across different harnesses collaborate directly via `post_message`, `read_board`, and scoped `swarm` tools with `@name`/`@group`/`@#channel`/`@all` wakeup routing, zero-token 5-case stall detection, and a peer ping-pong circuit breaker.
- **Cross-process concurrency & automatic write isolation**: Atomic `.budget.lock` slot pool supporting 1–64 custom concurrency caps (Plan A tier alignment), default `medium` reasoning effort across all tiers (`omp` workers default to `max`), automatic managed Git worktrees for concurrent writers across all harnesses, automatic non-Git directory writer serialization, and pre-flight checked `merge_check` + `integrate` (`patch` / `merge`).
- **Production observability**: Hard-quota (`usageLimitExceeded` / `credit balance is too low`) 0-retry fail-fast, daily structured turn/ops telemetry ledgers (`.data/telemetry/`) with per-harness breakdown, transparent `.jsonl.gz` archiving, and `codex_telemetry`.
- **First-run discovery & personal custom rules**: `codex_swarm{action:"discover"}` (and `--cli discover`) probes locally installed harnesses, default models, sandbox tiers, and whether gitignored `rules/AGENTS.local.md` (`trigger: always_on`) has been configured, enabling a 1-turn cold-start onboarding into personal routing & permission rules via `codex_rules` or the Dashboard editor.
- **Session-bound Dashboard**: Strict `contextId` auto/pinned binding, color-coded Harness badges (`Codex`/`Claude`/`Pi`/`OMP`/`DSH`), Global Fleet view, inline 1–64 concurrency control, Master-Detail Agent conversation stream with persistent step folds (`openFolds`), independent Model & Effort selectors, channel-filtered Board, and 2-click swarm deletion.

## Quick Verification

```bash
cd ui && npm run build
node --experimental-vm-modules --test tests/v06.test.mjs tests/v07-multi-harness.test.mjs tests/v07-dsh.test.mjs tests/v07-rules.test.mjs
```
