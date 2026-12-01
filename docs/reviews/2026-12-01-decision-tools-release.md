# Decision Tools release — 2026-12-01

## Behavior and compatibility

Decision Tools is an opt-in Chatflow configuration under Advanced. The OpenRouter Decisions model is one editable model ID; credentials reuse the workspace OpenRouter API Key credential and support comma-separated keys. No fixed tool count is configured. Existing workflows remain OFF until explicitly saved ON. Imported or cloned flows start OFF.

Each ToolAgent selects from its effective, connected runtime tools after moderation and overrides. Canonical enabled `vora_tool_knowledge_base_myfolder` is always available, including when its display name is overridden. Disabled/disconnected tools never become candidates. New tools appear automatically on subsequent predictions. A parent and each of its four child workflows keep independent settings; no selection or configuration is inherited.

The original agent executor, tool objects, Return Direct semantics, call/result pairs, memory and parallel execution remain intact. Only model-visible schemas are selected. A request-local selection is reused across plans; executed permitted tools can widen it, but it cannot shrink mid-turn. A session hashes to one key; sessionless calls rotate within the process. Provider errors, missing/uncertain results, images/audio, invalid metadata and the cumulative two-second decision budget fall back to all allowed tools. Caller cancellation aborts rather than restarting execution.

OFF/unset/invalid settings run the previous runnable directly: no decision API call, credential lookup, extra history read or prompt projection. Queued ON requests recheck the saved revision before their first decision call; newly saved OFF settings prevent old queued selection. A separate workspace-scoped settings endpoint and atomic apiConfig compare-and-swap prevent stale canvas/configuration saves from restoring an old ON state.

VORA emits optional hashes and UTF-16 ranges for server-owned tool-routing sections. Full original system text is unchanged; only valid, non-required routing ranges can be omitted on an enabled request. Core rules, persona, RAG and full stable context snapshots remain intact. No database migration, environment variable or production prompt edit is required.

## Validation and rollout

Validated with full Flowise and Worker builds; focused streaming, Return Direct, cancellation, key routing, revision conflicts and four parent/child ON/OFF combinations over an HTTP child fixture; server configuration/export regressions; VORA Flowise request, snapshot, route tests and its production build. Model/provider tests are deterministic fixtures, not new latency or live classification-quality measurements. Existing full-suite date assertions require `TZ=UTC`; local VORA validation uses an unreachable test DB URL solely to satisfy configuration loading.

Deploy the Flowise Worker first, then Flowise web/server, then VORA web and its worker. VORA changes are based on the currently live pinned commit, avoiding unrelated unreleased main-branch changes. Verify exact live commit IDs, health and the configuration UI. Do not bulk-enable workflows. Feature-level rollback is Save OFF on the affected workflow; deployment rollback uses the prior live commit.

## Scope limits

This release selects tools for ToolAgent chatflows, not Agentflow V2 or arbitrary agent types. It deliberately falls back for non-text requests. A probabilistic selector can still omit a useful tool; conservative scoring and monotonic expansion reduce, but cannot prove absence of, quality regressions. Production activation should compare complete answer/tool success and total response latency, not just tool count or the classifier's latency.

## Learning review

Trail check's keyword warnings were inspected. The code does not cap selections, share selections with child workflows, restore cached selection after OFF, or invoke the model inside the routing lambda. Tests exercise these boundaries. The lambda returns a nested RunnableSequence so LangChain token streaming reaches the bound model.

## Routing input correction (policy 2)

The Decision API now receives only the current user request and every effective tool's name plus a locally extracted short purpose/usage-condition description. It receives no main-model system prompt, conversation history, tool call arguments/results, executable tool code, full input schemas or Return Direct metadata. Markdown examples and code blocks are excluded. Most descriptions are bounded to 800 characters; a broad hub capability index can use up to 1,200. No extra summarizer model call is introduced. Descriptions are derived anew from effective tool definitions on each prediction, so additions and edits automatically participate.

The selection is reused for all subsequent plans within that prediction instead of resending the same request/catalog to the Decision API. Batching for very large catalogs and the bounded provider retry remain intact. Previously executed permitted tools remain visible. A new user prediction makes a fresh selection. An unresolved reference in the current request, uncertain provider response or provider failure restores all allowed tools; the selector does not receive omitted history to resolve the reference.

The main LLM still receives its original system/history/current input/scratchpad and the original full descriptions and schemas of selected tools. The existing hash-validated tool-routing projection is unchanged. OFF is the unchanged legacy branch. VORA, saved workflow settings, credentials, database and prompts are unchanged by this correction.

Validation includes an intercepted provider-body test, exact main-model message equality with OFF, original tool identity/schema preservation, repeated-plan call counts, RAG retention, new/edited tools, fail-open behavior, cancellation, Return Direct and streaming. Extractive summaries and probabilistic selection cannot guarantee recall on every request. Local payload character counts are not measured provider tokens or end-to-end speed improvements.
