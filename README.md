# Codex Swarm (`codex-swarm`)

An **Antigravity** plugin that connects your local **OpenAI Codex CLI** (`codex`) as a production-grade, swarm-style multi-agent orchestration fleet — complete with **lossless content-addressed artifact handoffs**, **durable multi-stage DAG pipelines**, **managed Git worktrees**, **multi-chat isolation**, **hard concurrency guards**, **zero-quota background wakeup**, and an **interactive MCP App live dashboard** right inside Antigravity's side pane & sidebar.

---

## Key Features (v0.3.0)

- **Zero-Loss Artifact Blackboard (`swarm_artifact`, `fromWorkers`, `attachArtifacts`)**
  - Every completed Codex worker turn is immutably archived to `artifacts/objects/<sha256>` with a manifest (`turn-N.handoff.json`), SHA-256 checksum, and exact byte count.
  - Downstream workers (even **across different swarms**) receive pinned file pointers and hashes instead of truncated board snippets.
  - Full reports of any size can be read losslessly with UTF-8-safe byte pagination (`offsetBytes` / `maxBytes`) — zero split CJK/emoji characters.
- **Durable Multi-Stage DAG Pipelines (`swarm_pipeline`)**
  - Define multi-stage workflows (`dependsOn`, `inheritReports: true`), validated for cycles before launch.
  - Automatically advances ready stages on worker completion, blocks only downstream dependents of failed nodes (sibling branches continue), and respects the global concurrency cap.
- **Interactive MCP App Live Dashboard (`swarm_dashboard`)**
  - Renders natively in Antigravity's **Aux Pane (`+` → Codex Swarm)** and **Left Sidebar** (`ui://codex-swarm/dashboard.html`, `@modelcontextprotocol/ext-apps`, adapts to light/dark themes, **0 Antigravity model tokens**).
  - **Global Live Fleet view**: Monitor every running Codex worker across all swarms at once, and click any row to jump directly into its live command stream, commentary, Markdown/raw output, artifacts blackboard, DAG graph, or Git diff snapshot.
  - Inline follow-up composer (`codex exec resume`) and safe stop controls (strict PID identity verification; finished workers are never clobbered).
- **Zero-Quota Reactive Wakeup**
  - Uses a lightweight background `--cli swarm_wait` watcher (supporting up to 3600s per call) so Antigravity wakes up automatically when long-running Codex workers or multi-stage DAGs complete — spending **0 extra Antigravity subagent tokens**.
  - Optional opt-in `codex-worker` subagent (`model: flash_lite`) included for users who explicitly want native Subagents-pane cards.
- **Managed Git Worktrees & Diff Snapshots (`worktree: true`)**
  - Default `worktreeStrategy: "managed"` creates isolated worktrees under `.data/worktrees/<swarmId>/<name>` on dedicated `swarm/<id>/<name>` branches (keeping the main working tree clean) and records per-turn `turn-N.git.json` via `git status --porcelain=v2 -z`.
- **Multi-Chat Context Isolation & Hard Concurrency Cap**
  - Per-session `contextId` bindings prevent concurrent Antigravity chats from hijacking each other's active swarm.
  - Cross-process locked global concurrency budget (**hard cap: 24** concurrent Codex workers, configurable lower via `CODEX_SWARM_MAX_CONCURRENT`).
  - Recipient-filtered, oldest-first board delivery with accurate `lastBoardSeqDelivered` tracking.

---

## Requirements

- **Node.js** `>= 20` (runtime server has **zero** external npm dependencies; prebuilt `ui/dist/dashboard.html` is bundled for instant installation)
- **OpenAI Codex CLI** (`codex`) installed and authenticated (`codex login status`)
- **Antigravity** (Desktop App 2.0 / CLI / IDE extension)

---

## Installation

### Option 1: Antigravity CLI (Recommended)
```bash
agy plugin install https://github.com/LI-VIOLIENT/codex-swarm
```
Or inside an interactive Antigravity session:
```text
/plugin install https://github.com/LI-VIOLIENT/codex-swarm
```

### Option 2: Manual Clone into Global Plugins Directory
```bash
git clone https://github.com/LI-VIOLIENT/codex-swarm.git ~/.gemini/config/plugins/codex-swarm
```
Antigravity discovers plugins under `~/.gemini/config/plugins/` automatically (no restart required).

---

## MCP Tools Overview

| Tool | Purpose |
| :--- | :--- |
| `swarm_create` | Create a new Codex swarm session (supports optional `contextId` isolation). |
| `swarm_spawn` | Spawn 1 worker, `n` copies, or sharded `tasks` fan-out; supports `fromWorkers`, `attachArtifacts`, `mode: "review"`, `sandbox`, and managed `worktree`. |
| `swarm_send` | Resume a `waiting` worker via `codex exec resume <threadId>` with optional lossless attachments and incremental board updates. |
| `swarm_status` | Inspect active swarm roster or list all swarms (`listAll: true`) + global concurrency usage (`X/24`). |
| `swarm_wait` | Block until specified workers or an entire `pipelineId` DAG finishes (145s cap in MCP; up to 3600s in `--cli` background watcher mode). |
| `swarm_board` | Read the shared append-only message board (`board.jsonl`) or post coordinator decisions/notes. |
| `swarm_read` | Read `last`, `events`, `stderr`, `prompt`, `handoff`, or `git` streams (supports UTF-8-safe `offsetBytes`/`maxBytes` pagination). |
| `swarm_artifact` | `list`, `publish`, or `read` immutable SHA-256-verified artifacts with lossless pagination. |
| `swarm_pipeline` | `create`, `status`, `cancel`, or `retry` durable multi-stage DAG pipelines with automatic lossless report inheritance. |
| `swarm_kill` | Safely stop actively running workers (strict PID/command verification; preserves completed workers). |
| `swarm_dashboard` | Open/refresh the interactive **Codex Swarm** MCP App dashboard (`aux_pane` + `global` sidebar). |

---

## Development & Verification

```bash
# Rebuild the self-contained MCP App dashboard HTML (includes built-in ESM syntax & integrity assertions)
cd ui && npm install && npm run build

# Syntax-check all server modules
for f in server/*.mjs; do node --check "$f"; done

# Run isolated end-to-end verification tests (uses temp dir + mock Codex CLI, safe alongside live swarms)
node --experimental-vm-modules tests/smoke.test.mjs
```

---

## Architecture

```text
codex-swarm/
├── plugin.json               # Antigravity plugin manifest
├── mcp_config.json           # MCP stdio server registration (${PLUGIN_ROOT})
├── server/
│   ├── mcp-server.mjs        # Zero-dependency MCP stdio + CLI server & MCP App resource host
│   ├── swarm-core.mjs        # Concurrency locks, context isolation, recipient-filtered board, fleet state
│   ├── worker-runner.mjs     # Detached Codex process supervisor, JSONL parser, handoff & Git publisher
│   ├── artifacts.mjs         # Content-addressed immutable artifact store & UTF-8-safe byte pagination
│   ├── pipeline.mjs          # Durable DAG validator, scheduler, blocker propagation & retry engine
│   └── git-state.mjs         # Managed Git worktrees & porcelain-v2 diff snapshots
├── ui/
│   ├── src/{app.js,template.html}
│   ├── build.mjs             # Single-file bundler + build-time ESM/CSP integrity verifier
│   └── dist/dashboard.html   # Prebuilt self-contained MCP App UI
├── agents/codex-worker.md    # Optional opt-in Antigravity subagent bridge (flash_lite)
├── skills/codex-swarm/       # Orchestration runbook
├── rules/AGENTS.md           # Always-on routing & zero-quota guidelines
└── tests/smoke.test.mjs      # Isolated E2E test suite
```

## License

[MIT](./LICENSE)
