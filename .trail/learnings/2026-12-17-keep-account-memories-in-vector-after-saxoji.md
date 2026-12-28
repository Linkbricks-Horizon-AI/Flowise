---
title: Keep account memories in Vector after chat TTL and verify current versions before recall
author: Saxoji
date: 2026-12-17
branch: feature/adaptive-main-memory-20261217
id: l-0d5533df
scope: repo
status: active
src: agent
touches:
    - packages/server/src/services/intelligent-memory/broker.ts
    - packages/server/src/services/intelligent-memory/knowledge.test.ts
    - packages/server/src/services/intelligent-memory/knowledge.ts
    - packages/server/src/services/intelligent-memory/runtime.ts
---

## Decided

The account lifetime applies to the approved personal facts in Vector. Conversation TTL and the 48-item working set still govern Redis. The member directory keeps only keyed identifiers for revocation. Recall requires both an authentic record and a current directory entry. Final account anonymization, explicit erasure and superseding a fact retire its index entries.

## Tried and ruled out

Treating the Redis deadline as a universal expiry destroyed a useful memory after a chat expired. A synthetic expired source still recalled the right decision and cause through the existing queue. A late upsert can also race an immediate delete, so cleanup must outlive the claim.

## Watch out

BullMQ client SET options depend on the installed version. Verify with the real queue client. During a rolling deployment the previous prediction workers can still own jobs after Render marks the new deploy live. Check serving instance IDs and stalls before interpreting latency or recall.

In the code:

-   packages/server/src/services/intelligent-memory/knowledge.ts
-   packages/server/src/services/intelligent-memory/runtime.ts
-   packages/server/src/services/intelligent-memory/broker.ts
