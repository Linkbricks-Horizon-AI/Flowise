---
title: Keep the logical parent session separate from each child execution ID
author: Saxoji
date: 2026-12-02
branch: feature/decision-tools-20261201
cost: { minutes: 4, tokens: 95742 }
id: l-73c14ee8
scope: repo
status: active
src: agent
touches:
  - packages/components/nodes/tools/VoraChatflowTool/childPrediction.ts
  - packages/components/nodes/tools/VoraChatflowTool/VoraChatflowTool.ts
  - packages/components/nodes/tools/VoraChatflowTool/VoraChatflowTool.test.ts
  - packages/components/nodes/tools/VoraChatflowTool/childPrediction.test.ts
  - packages/components/nodes/tools/VoraChatflowTool/VoraChatflowTool.integration.test.ts
  - packages/components/src/agents.ts
  - packages/server/src/utils/index.ts
  - packages/server/src/utils/buildChatflow.ts
  - packages/components/nodes/agents/ToolAgent/ToolAgent.ts
  - packages/components/nodes/agentflow/Agent/Agent.ts
---

## Decided
A child prediction needs a deliberate logical session: inherit the parent when the saved override is empty, preserve a valid explicit child session, and honor Start New Session. Reject a missing effective session before issuing a request rather than silently creating a separate history. The user explicitly authorized this hardening and deployment on 2026-12-02.

## Tried and ruled out
Do not equate a fresh child chatId with a lost session, or restore shared Upstash storage to repair current tool results. The child chatId isolates one HTTP/SSE execution; the logical session is passed separately. Current tool results return directly and do not depend on MAIN reading SUB memory.

## Watch out
Callers that do not supply a parent session need an explicit child session or Start New Session. This deliberate failure is preferable to silently splitting history. Production hubs use ToolAgent, which supplies the parent session; generic Sequential Agent invoke paths need separate analysis before using this tool. Do not alter VORA override context composition or memory endpoint configuration as part of this fix.

In the code: packages/components/nodes/tools/VoraChatflowTool/childPrediction.ts; VoraChatflowTool.ts; MAIN/SUB Decision ON/OFF integration tests.
