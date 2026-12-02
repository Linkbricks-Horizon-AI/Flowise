# Decision Tools fallback hardening — 2026-12-02

Decision errors and a final empty selection now restore the current ToolAgent's effective tool registry. This registry already reflects graph connections and permitted user overrides; restoration does not enable disconnected or disabled tools.

## Behavior

| Situation | Result |
| --- | --- |
| Decision OFF or invalid/absent configuration | Existing legacy branch; no selector request or credential lookup |
| Decision HTTP/network/JSON failure or existing two-second budget exceeded | Restore every effective tool for the rest of this prediction |
| Missing, invalid or refused context/tool answer, including a partial later batch | Restore every effective tool; do not retain a partially trusted selection |
| Valid but insufficient request context | Existing full-registry fallback |
| Valid response leaves the final selected set empty | Restore every effective tool |
| Original effective registry empty | Keep it empty; no provider request |
| Effective mandatory RAG or an explicit required tool remains | The final selection is nonempty; ordinary selection continues |
| Selected business tool returns no matches or a failure result | Ordinary agent planning within the provided tools; no result-triggered expansion |
| Caller cancels, including just before a successful Decision response arrives | Abort; never resume through fallback |

Fallback only restores model-visible tool availability. It does not invoke tools, restart a workflow, repeat completed business operations or change Return Direct. No additional Decision call is made on later plans after fallback. The model still decides which available tools to invoke.

The probability threshold, two-second budget, at-most-two provider attempts, session key assignment, RAG retention, description compaction and workflow independence remain unchanged. Decision policy telemetry is version 3. VORA override composition, stored workflows, credentials, memory and the tool executor are unchanged.

## Verification

- Added tests failed against the previous runtime and pass with the patch.
- Runtime tests cover empty selection, malformed/missing/refused probabilities, partial batches, provider HTTP errors, malformed JSON, timeout, a late response, caller cancellation, prediction isolation and ordinary no-result observations.
- Actual ToolAgent fixture tests compare fallback and OFF messages, outputs, memory writes, streaming and direct-return execution counts. All business tools and the Decision provider are mocked; no production image or model calls are made.
- Decision Tools, ToolAgent and VoraChatflowTool: 8 suites / 202 tests passed in each repository. Both `pnpm build:docker` builds passed. `scripts/check-worker-sync.mjs` verified 2,491 shared files, with only the intended Docker entrypoint difference.
- `trail check` passed in both repositories. Its lexical warnings about test tool calls/streaming were reviewed: all added business tools are fixtures; production model traversal, memory and execution code are untouched.
- Release Worker first, then Web, and verify the exact live commits, startup logs and `/api/v1/ready`. Do not toggle workflow settings or redeploy VORA for this change.

These checks establish the fallback contract and compatibility in fixtures. They do not establish model quality, real provider latency or a guarantee against every possible model-generated repeated tool call.
