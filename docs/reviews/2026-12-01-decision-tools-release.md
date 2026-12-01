# Decision Tools release — 2026-12-01

## Behavior and compatibility

Decision Tools is an opt-in Chatflow configuration under Advanced. The OpenRouter Decisions model is one editable model ID; credentials reuse the workspace OpenRouter API Key credential and support comma-separated keys. No fixed tool count is configured. Existing workflows remain OFF until explicitly saved ON. Imported or cloned flows start OFF.

Each ToolAgent selects from its effective, connected runtime tools after moderation and overrides. Canonical enabled `vora_tool_knowledge_base_myfolder` is always available, including when its display name is overridden. Disabled/disconnected tools never become candidates. New tools appear automatically on subsequent predictions. A parent and each of its four child workflows keep independent settings; no selection or configuration is inherited.

The original agent executor, tool objects, Return Direct semantics, call/result pairs, memory and parallel execution remain intact. Only model-visible schemas are selected. A request-local selection can widen after tool results but cannot shrink mid-turn. A session hashes to one key; sessionless calls rotate within the process. Provider errors, missing/uncertain results, images/audio, invalid metadata and the cumulative two-second decision budget fall back to all allowed tools. Caller cancellation aborts rather than restarting execution.

OFF/unset/invalid settings run the previous runnable directly: no decision API call, credential lookup, extra history read or prompt projection. Queued ON requests recheck the saved revision before their first decision call; newly saved OFF settings prevent old queued selection. A separate workspace-scoped settings endpoint and atomic apiConfig compare-and-swap prevent stale canvas/configuration saves from restoring an old ON state.

VORA emits optional hashes and UTF-16 ranges for server-owned tool-routing sections. Full original system text is unchanged; only valid, non-required routing ranges can be omitted on an enabled request. Core rules, persona, RAG and full stable context snapshots remain intact. No database migration, environment variable or production prompt edit is required.

## Validation and rollout

Validated with full Flowise and Worker builds; focused streaming, Return Direct, cancellation, key routing, revision conflicts and four parent/child ON/OFF combinations over an HTTP child fixture; server configuration/export regressions; VORA Flowise request, snapshot, route tests and its production build. Model/provider tests are deterministic fixtures, not new latency or live classification-quality measurements. Existing full-suite date assertions require `TZ=UTC`; local VORA validation uses an unreachable test DB URL solely to satisfy configuration loading.

Deploy the Flowise Worker first, then Flowise web/server, then VORA web and its worker. VORA changes are based on the currently live pinned commit, avoiding unrelated unreleased main-branch changes. Verify exact live commit IDs, health and the configuration UI. Do not bulk-enable workflows. Feature-level rollback is Save OFF on the affected workflow; deployment rollback uses the prior live commit.

## Scope limits

This release selects tools for ToolAgent chatflows, not Agentflow V2 or arbitrary agent types. It deliberately falls back for non-text requests. A probabilistic selector can still omit a useful tool; conservative scoring and monotonic expansion reduce, but cannot prove absence of, quality regressions. Production activation should compare complete answer/tool success and total response latency, not just tool count or the classifier's latency.

## Learning review

Trail check's keyword warnings were inspected. The code does not cap selections, share selections with child workflows, restore cached selection after OFF, or invoke the model inside the routing lambda. Tests exercise these boundaries. The lambda returns a nested RunnableSequence so LangChain token streaming reaches the bound model.
