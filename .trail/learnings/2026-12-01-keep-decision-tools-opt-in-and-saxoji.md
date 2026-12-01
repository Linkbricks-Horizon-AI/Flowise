---
title: Keep Decision Tools opt in and preserve token streaming through nested runnables
author: Saxoji
date: 2026-12-01
branch: feature/decision-tools-20261201
id: l-f46a8b0d
scope: repo
status: active
src: agent
touches:
  - packages/components/nodes/agents/ToolAgent/ToolAgent.ts
---

## Decided
Decision Tools is a per-workflow, request-local opt-in. An unset or disabled setting takes the original agent path. The model sees the selected schemas while the executor retains its original allowed registry. Personal-folder RAG remains eligible when effectively enabled, and selections only widen during a turn. Child workflows make their own decisions because parent state would otherwise silently change their behavior.

A routing lambda must return a nested RunnableSequence containing the selected prompt and bound model. This lets LangChain stream traversal reach the model and preserves existing SSE callbacks. Keep the queued-request revision check immediately before the first decision request so a saved OFF state cannot be resurrected by old jobs.

## Tried and ruled out
Invoking the bound model inside the async routing lambda buffered final text. The integration test lost its token event even though the final answer still looked correct. Returning the runnable restored stream tokens. A final-answer-only test would miss this regression.

## Watch out
A stale generic canvas or configuration save must not overwrite the Decision Tools revision. Settings use a separate workspace-scoped endpoint and atomic apiConfig compare-and-swap. Failure or uncertainty widens back to all allowed tools; never rerun a business tool as a fallback. Do not use synthetic tool names to re-enable disabled tools.

In the code: packages/components/nodes/agents/ToolAgent/ToolAgent.ts, ToolAgent.streaming.test.ts, packages/components/src/decisionTools/runtime.ts, packages/server/src/services/decision-tools/index.ts. VORA emits optional hash-validated tool-routing boundaries while keeping the original full system prompt and snapshot unchanged.
