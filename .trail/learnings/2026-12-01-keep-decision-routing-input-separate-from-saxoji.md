---
title: Keep Decision routing input separate from the full main model context
author: Saxoji
date: 2026-12-01
branch: feature/decision-tools-20261201
id: l-f4cb0d95
scope: repo
status: active
src: agent
touches:
  - docs/reviews/2026-12-01-decision-tools-release.md
  - packages/components/nodes/agents/ToolAgent/ToolAgent.streaming.test.ts
  - packages/components/src/decisionTools/runtime.test.ts
  - packages/components/src/decisionTools/runtime.ts
---

## Decided
The user clarified the two-stage contract after observing very large Decision input usage: Decision receives only the current user request and all effective tool names with short purpose/when-to-use/condition descriptions. The actual main LLM keeps its existing context and receives the full original definitions of selected tools. Do not confuse classifier input reduction with trimming the final agent's history or selected-tool argument schemas.

Build the routing descriptions locally from current definitions, omitting code, examples and schemas, so new or edited tools participate without another synchronous model call. Reuse one selection pass within the prediction because sending the identical current request and catalog after every tool result adds latency without providing new information. Retain executed permitted tools and existing fail-open paths.

## Tried and ruled out
Copying the full formatted system/history/scratchpad and full tool schemas into the classifier makes the selection step large. Fewer main-model schemas alone does not establish lower total tokens or latency. A compact synthetic catalog also does not establish the size of the actual production payload.

## Watch out
An isolated follow-up request can lack the reference needed for routing; fall back to all allowed tools rather than importing history into Decision. Extractive summaries are not a guarantee of semantic recall. Preserve enabled personal-folder RAG, no fixed selection count, independent child workflow settings, strict legacy OFF behavior, the executable registry and streaming. Report payload character counts separately from provider usage and total response latency.

In the code: packages/components/src/decisionTools/runtime.ts, description.ts, runtime.test.ts and nodes/agents/ToolAgent/ToolAgent.streaming.test.ts. Policy version 2 records the lighter input contract. No VORA changes are required for this correction.
