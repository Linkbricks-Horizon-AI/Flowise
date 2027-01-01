---
title: Keep prediction failover before the first side effect and preserve the job
author: Saxoji
date: 2027-01-01
branch: main
id: l-f42ea709
scope: repo
status: active
src: agent
touches:
    - packages/components/src/utils.test.ts
    - packages/components/src/utils.ts
    - packages/server/src/AbortControllerPool.ts
    - packages/server/src/commands/start.ts
    - packages/server/src/commands/worker.ts
    - packages/server/src/controllers/predictions/index.test.ts
    - packages/server/src/controllers/predictions/index.ts
    - packages/server/src/queue/BaseQueue.ts
    - packages/server/src/queue/PredictionQueue.metering.test.ts
    - packages/server/src/queue/PredictionQueue.ts
---

## Decided

A live worker can return an immediate terminal failure for every job while peers stay healthy. Compare the same workflow across worker instances before changing memory or login logic. For a confirmed local fault before execution, pause that consumer and return the original job to waiting once. A two-worker Redis check confirmed a single completion and a working resumed consumer.

## Tried and ruled out

Stalled-job recovery and polling for missing completion events cannot help when a job has already failed normally. Starting another prediction can repeat tool calls, metering and stream frames. A new job also loses the original waiter.

## Watch out

The pause promise waits for all active work including the current job. Never await it inside the processor. A worker can only resume after its run loop has exited. Recheck cancellation when work is handed off. Do not generalize to model errors or requests that may already have stored files.

In the code:

-   packages/server/src/queue/PredictionQueue.ts and predictionFailover.ts
-   packages/server/src/utils/buildChatflow.ts
-   BullMQ 5.45.2 uses attemptsStarted for every activation. Worker.RateLimitError() returns the same job to waiting without applying a global rate limit.
