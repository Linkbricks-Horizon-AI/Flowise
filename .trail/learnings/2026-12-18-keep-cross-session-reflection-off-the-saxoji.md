---
title: Keep cross-session reflection off the ordinary chat latency path
author: Saxoji
date: 2026-12-18
branch: feature/hindsight-observations-20261218
id: l-0a015137
scope: repo
status: active
src: agent
touches:
    - packages/server/src/services/intelligent-memory/runtime.ts
    - packages/server/src/services/intelligent-memory/knowledge.ts
    - packages/server/src/services/intelligent-memory/observations.ts
    - packages/server/src/services/intelligent-memory/index.test.ts
---

## Decided

The user wants existing chat response times protected as the memory system gains richer reasoning. Measure dispatch separately from lookup completion and first visible tokens separately from stream completion. Only a signed personal lookup can use a follow-up search. The first verified result must be usable while that search is still blocked.

## Tried and ruled out

Timing only a successful final lookup misses a slow second pass. A test that withheld the second response made the distinction observable. Making the memory worker classify every user query would put its external model request on the interactive path. Rank standing questions after retention instead.

## Watch out

A delayed page write can race with a correction. Invalidating a stored page alone leaves the old review lease in the way of a fresh review. Clear the lease and page atomically and verify both the lease and the current evidence generation when publishing. Avoid storing a second text summary that can outlive erasure.

In the code:

-   packages/server/src/services/intelligent-memory/runtime.ts
-   packages/server/src/services/intelligent-memory/knowledge.ts
-   packages/server/src/services/intelligent-memory/observations.ts
-   packages/server/src/services/intelligent-memory/index.test.ts
