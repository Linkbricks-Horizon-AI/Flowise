---
title: Require the current user shortcut for manual memory before and after input preparation
author: Saxoji
date: 2026-12-17
branch: feature/adaptive-main-memory-20261217
id: l-0ea0cb8f
scope: repo
status: active
src: agent
touches:
    - packages/components/nodes/agents/ToolAgent/ToolAgent.streaming.test.ts
    - packages/components/nodes/agents/ToolAgent/ToolAgent.ts
    - packages/components/src/index.ts
    - packages/components/src/intelligentMemory/projection.ts
    - packages/server/src/services/intelligent-memory/broker.ts
    - packages/server/src/services/intelligent-memory/factPolicy.ts
    - packages/server/src/services/intelligent-memory/hybrid.ts
    - packages/server/src/services/intelligent-memory/index.test.ts
    - packages/server/src/services/intelligent-memory/knowledge.ts
    - packages/server/src/services/intelligent-memory/runtime.ts
---

## Decided

The legacy VORA personal-memory tools require a literal current-user @vmemory shortcut. An ordinary request to remember something belongs to automatic private memory when enabled. Exclude those four tools before selection, binding and execution, while keeping the complete registered names for original manifest validation. A typed shortcut also opts that turn out of the automatic path.

## Tried and ruled out

The agent's final input includes text prepended from uploads, so checking that input alone would also admit a tag in a file. Checking only the submitted text would miss a tag removed by input moderation. Check both. Returning translated labels from the worker broke verbatim grounding, and brief relationship statements were inconsistently skipped by the model even with the same text.

## Watch out

Neither model output nor stored facts may authorize or suppress tools. Only an exact local personal question with signed evidence can opt out on selector fallback. Keep the authenticated fact policy matched across web, prediction worker and the independent memory worker. Reject the whole input on a refusal before picking personal sentences.

In the code: packages/server/src/utils/buildChatflow.ts captures the original trigger, packages/components/nodes/agents/ToolAgent/ToolAgent.ts binds the filtered registry and packages/server/src/services/intelligent-memory/nativeMemory.ts handles direct lookups. Exercise off, selected and fallback routes in ToolAgent.streaming.test.ts.
