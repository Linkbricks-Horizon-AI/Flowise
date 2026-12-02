---
title: Restore eligible tools only when selection is unreliable or empty
author: Saxoji
date: 2026-12-02
branch: feature/decision-tools-20261201
id: l-20f11752
scope: repo
status: active
src: agent
touches:
  - packages/components/nodes/agents/ToolAgent/ToolAgent.streaming.test.ts
  - packages/components/src/decisionTools/runtime.test.ts
  - packages/components/src/decisionTools/runtime.ts
---

## Decided
Fallback restores the current ToolAgent's effective connected and enabled registry when Decision times out, fails, supplies incomplete or invalid scores, or leaves the final selected set empty while eligible tools exist. The user explicitly requested the empty-selection case. Keep all selected candidates otherwise, with no fixed count cap.

## Tried and ruled out
Do not treat a business tool returning no matches or an unsuccessful result as a selector failure. The user clarified that ordinary planning within the supplied tools is the intended behavior, so result-text heuristics, automatic whole-workflow replay, and unrequested full expansion are outside this change.

## Watch out
Fallback changes visibility, not execution. Never restore disconnected or user-disabled tools, replay successful operations, or revive caller cancellation. Keep effective mandatory personal RAG, independent parent/child settings, Decision OFF, VORA override composition, memory, Return Direct and streaming intact. An empty original registry stays empty; mandatory retained tools mean the final selection is not empty.

In the code: packages/components/src/decisionTools/runtime.ts; regression coverage in runtime.test.ts and nodes/agents/ToolAgent/ToolAgent.streaming.test.ts. Apply the same runtime and tests to Flowise Web and Worker. No VORA or production workflow setting change is needed.
