---
title: Validate child session inheritance separately from memory storage
author: Saxoji
date: 2026-12-02
branch: feature/decision-tools-20261201
cost: { minutes: 4, tokens: 136820 }
id: l-99eac392
scope: repo
status: active
src: agent
touches:
  - packages/components/nodes/tools/VoraChatflowTool/childPrediction.ts
  - packages/server/src/utils/index.ts
  - packages/components/nodes/tools/VoraChatflowTool/VoraChatflowTool.ts
  - packages/components/nodes/tools/VoraChatflowTool/childPrediction.test.ts
  - packages/components/nodes/tools/VoraChatflowTool/VoraChatflowTool.test.ts
  - packages/components/nodes/tools/VoraChatflowTool/VoraChatflowTool.integration.test.ts
  - packages/components/src/agents.ts
  - packages/components/nodes/agents/ToolAgent/ToolAgent.ts
  - packages/components/src/decisionTools/runtime.ts
  - packages/server/src/utils/buildChatflow.ts
---

## Decided
Treat a new child chatId as execution isolation, not lost conversation identity. The logical sessionId must be checked in the generated child request and at the child server resolver. Different Upstash endpoints isolate history even when sessionId is identical; they do not prevent the current HTTP tool result returning to MAIN.

## Tried and ruled out
The 2026-12-02 audit executed the actual child request builder and server resolver. Empty/null/falsy explicit child session overrides erase a valid parent session and fall back to the child's new chatId. A missing fourth tool-call flowConfig/sessionId does the same, even if parent chatId is present. These are reproduced defensive gaps, not implemented fixes or proven causes of the reported PDF incident. Concurrent calls on one tool kept separate A/B sessions, and Decision ON/OFF preserved the fourth flowConfig argument and memory session in local tests.

## Watch out
The current four MAIN hubs had new-session mode OFF and no child session override. Stored child records all had a same-session parent in MAIN or other caller workflows; a parent missing from only MAIN is not proof of session loss. Query other caller workflows before classifying orphans. The user manually deleted a completed VORA conversation, so its currently missing MAIN memory key is not proof of a past failure. Preserve the user's existing VORA override context composition and memory policy; recommendations in this note are not authorization to change them.

In the code: packages/components/nodes/tools/VoraChatflowTool/childPrediction.ts spreads explicit override after sessionId; VoraChatflowTool.ts reads flowConfig.sessionId without a missing-session guard; packages/server/src/utils/index.ts getMemorySessionId falls back on falsy input. ToolAgent saves the user question and final answer, not the full child scratchpad. Audit artifacts and 13 mocked local checks are under ../reviews/vora-main-sub-session-audit-20261202.md.
