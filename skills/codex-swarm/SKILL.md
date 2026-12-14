---
name: codex-swarm
description: Orchestrate a multi-agent swarm of local OpenAI Codex CLI workers inside Antigravity, with lossless artifact handoffs, durable DAG pipelines, managed Git worktree tracking, multi-chat context isolation, 24-worker concurrency guard, and a live fleet dashboard.
---

# Codex Swarm v0.3.0 Orchestration Guide

Use this skill when the user wants to delegate work to local **OpenAI Codex CLI** (`codex`) or orchestrate **multiple parallel / staged Codex agents** with zero-loss information handoff and zero-quota monitoring.

## Core v0.3.0 Capabilities

1. **Zero-Loss Artifact Blackboard (`swarm_artifact`, `fromWorkers`, `attachArtifacts`)**:
   - Every completed worker turn is immutably published to `swarms/<id>/artifacts/objects/<sha256>` with a manifest (`turn-N.handoff.json`), SHA-256 digest, and exact byte count.
   - Pass `fromWorkers: ["upstream"]` (or `{ swarmId, name, turn }`, supporting **cross-swarm** handoffs!) and/or `attachArtifacts: ["spec-v1"]` into `swarm_spawn` or `swarm_send`. The engine pins exact digests and injects absolute readable file paths into the downstream prompt so zero details are lost to board preview truncation.
   - Read complete arbitrarily large reports losslessly with UTF-8-safe byte pagination: `swarm_artifact({ action: "read", artifactId, offsetBytes, maxBytes })` or `swarm_read({ name, stream: "last", offsetBytes, maxBytes })`.

2. **Durable Multi-Stage DAG Pipelines (`swarm_pipeline`)**:
   - Declare stages with `dependsOn: [...]` and `inheritReports: true` (default).
   - Validates acyclicity before launch, automatically advances dependent stages on completion (including via `worker-runner.mjs` wakeup and `swarm_wait({ pipelineId })`), automatically blocks dependents of a failed branch while letting sibling branches finish, and respects the global 24-worker budget.

3. **Multi-Chat Context Isolation (`contextId` + Explicit `swarmId`)**:
   - Always pass explicit `swarmId` after `swarm_create` (and optionally `contextId`) so parallel Antigravity conversations in the same workspace never hijack each other via global `active.json`.

4. **Managed Git Worktrees & Diff Snapshots (`worktree: true`)**:
   - Default `worktreeStrategy: "managed"` creates a tracked Git worktree on branch `swarm/<shortId>/<name>` under `.data/worktrees/` (keeping the user's repo clean) and records per-turn `turn-N.git.json` (`branch`, `actualCwd`, `counts`, `files`) visible in `swarm_read({ stream: "git" })` and the dashboard.

5. **Zero-Quota Live Monitoring & Wakeup (Default)**:
   - Call `swarm_dashboard` to view the **Global Live Fleet** (all running workers across all swarms), **Artifacts Blackboard**, **DAG Pipelines**, **Git Snapshots**, and **Live Command Timeline** in the side pane (**0 Antigravity model tokens**).
   - For long-running tasks (>60s), wait using a single background shell watcher via `run_command` (`WaitMsBeforeAsync: 500`):
     ```bash
     node "$HOME/.gemini/config/plugins/codex-swarm/server/mcp-server.mjs" --cli swarm_wait '{"swarmId":"<swarmId>","timeoutSec":1800}'
     # Or wait across an entire multi-stage DAG:
     node "$HOME/.gemini/config/plugins/codex-swarm/server/mcp-server.mjs" --cli swarm_wait '{"swarmId":"<swarmId>","pipelineId":"<pipeId>","timeoutSec":1800}'
     ```
     Then stop calling tools — Antigravity wakes you automatically with **0 extra Antigravity tokens**.
   - **Do NOT spawn `codex-worker` subagents by default**; only invoke `invoke_subagent(TypeName="codex-worker", Model="flash_lite", ...)` if explicitly requested.

## Swarm Design Rules
- **Default to 1 worker** for routine Codex delegation; scale to 2–4 for clean independent tracks (hard global cap: **24** concurrent workers).
- **Separate readers from concurrent authors**: `read-only` for auditors/verifiers; `workspace-write` + `worktree: true` whenever 2+ authors edit the same Git repo concurrently.
- **Reuse `waiting` workers via `swarm_send`** instead of spawning fresh workers when iterating on the same task.
