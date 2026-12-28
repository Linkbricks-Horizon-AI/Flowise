---
title: Make erasure recoverable across settings revisions and keep personal facts out of tools
author: Saxoji
date: 2026-12-17
branch: feature/adaptive-main-memory-20261217
id: l-fe263ed2
scope: repo
status: active
src: agent
touches:
    - packages/components/nodes/agents/ToolAgent/ToolAgent.ts
    - packages/components/src/intelligentMemory/projection.test.ts
    - packages/components/src/intelligentMemory/projection.ts
    - packages/server/src/services/intelligent-memory/MEMORY-NOTICES.md
    - packages/server/src/services/intelligent-memory/adaptive.ts
    - packages/server/src/services/intelligent-memory/broker.ts
    - packages/server/src/services/intelligent-memory/embeddingData.ts
    - packages/server/src/services/intelligent-memory/factPolicy.ts
    - packages/server/src/services/intelligent-memory/hybrid.ts
    - packages/server/src/services/intelligent-memory/knowledge.test.ts
---

## Decided

The deletion registry follows the verified owner and workflow binding across revisions, while ordinary recall stays revision-specific. Keep deletion receipts in the same Redis script that removes facts and wait for worker acknowledgement before dropping them. Only a model invocation without callable tools can see private facts.

## Tried and ruled out

Immediate queue dispatch can fail after the Redis write. A revision change can also hide an older bank from a reset. A synthetic revision change and a deliberately dropped removal confirmed that the worker can recover and acknowledge the deletion.

## Watch out

Retaining memory on ordinary chat deletion is intentional. A direct forget request is different. A style reset only affects style. Memory projection happens after Decision Tools selection. Preserving the original messages does not duplicate the classifier input.

In the code:

-   packages/server/src/services/intelligent-memory/knowledge.ts and broker.ts
-   packages/components/nodes/agents/ToolAgent/ToolAgent.ts
