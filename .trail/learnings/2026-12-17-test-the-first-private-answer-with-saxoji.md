---
title: Test the first private answer with both Redis copies expired
author: Saxoji
date: 2026-12-17
branch: feature/adaptive-main-memory-20261217
id: l-e36e72e1
scope: repo
status: active
src: agent
touches:
    - packages/components/nodes/agents/ToolAgent/ToolAgent.streaming.test.ts
    - packages/components/nodes/agents/ToolAgent/ToolAgent.ts
    - packages/components/src/intelligentMemory/projection.test.ts
    - packages/components/src/intelligentMemory/projection.ts
    - packages/server/src/services/intelligent-memory/index.test.ts
    - packages/server/src/services/intelligent-memory/runtime.ts
---

## Decided

Time the first answer after both Redis copies expire. Start the signed Vector lookup concurrently and allow a short wait only after a first-step fallback on a direct question about the verified user's own memory. Keep the selector, tool-bound messages and ordinary traffic independent of the search. Validate the returned version against the current directory.

## Tried and ruled out

A successful remote hit and a correct second answer hid a failed first answer. Two cold questions in Chinese missed the same project while the background search refilled the cache. One fallback even invoked a folder tool. Keeping the fast copy during the expiry test masked this race.

## Watch out

In the code:

-   packages/server/src/services/intelligent-memory/runtime.ts starts the lookup and accounts for time already spent selecting tools.
-   packages/components/nodes/agents/ToolAgent/ToolAgent.ts keeps selected and post-tool paths separate from private answers.
-   packages/components/src/intelligentMemory/projection.ts must release the timer on abort, failure and completion. A timeout must neither extend validity nor cancel the background cache refill.
