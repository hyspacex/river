# Runtime guide

This document explains how the runtime behaves today. Use it as the implementation-facing companion to the repository [README](../README.md). Use [reverse-engineering notes](./reverse-engineering-notes.md) for historical rationale.

## Main pieces

| Module | Responsibility |
| --- | --- |
| `AgentEngine` | Orchestrates the loop, owns sessions, and streams events. |
| `ToolRegistry` | Stores tool definitions, sorts them deterministically, and exposes deferred-tool discovery. |
| `ToolExecutor` | Validates tool input, evaluates permissions, executes tools, and batches concurrency-safe calls. |
| `ContextManager` | Normalizes the transcript and applies compaction before each model call. |
| `RecoveryManager` | Handles context overflow and output truncation with bounded retries. |
| `PermissionPolicy` / `RiskAwarePolicy` | Decides whether a tool call is allowed, denied, or requires confirmation. |
| `ScriptedModel` | Test and demo model that returns pre-seeded responses. |
| `BedrockConverseModel` | Real provider adapter for Amazon Bedrock's `Converse` API. |

## Engine lifecycle

`AgentEngine.run(input, options)` is an async generator. A typical turn looks like this:

1. Create or reuse a session.
2. Append the new user message to `session.messages`.
3. Build the system prompt through `PromptBuilder`.
4. Normalize and compact history through `ContextManager.prepare(session)`.
5. Ask the registry for currently loaded tools.
6. Call `model.complete()` with normalized messages, loaded tools, the full tool list, and the current output-token cap.
7. Append the assistant response to the session.
8. Let `RecoveryManager` react to stop reasons such as `max_output_tokens`.
9. If the assistant requested tools, execute them through `ToolExecutor`, append resulting tool messages, and continue the loop.
10. Stop when the model ends the turn with no tool calls, the run is aborted, or `maxTurns` is reached.

The engine injects `tool.search` automatically unless the registry already contains a tool with that name.

## Event stream

The async generator yields structured events as the run progresses.

| Event type | Meaning |
| --- | --- |
| `message` | A user or assistant message was appended to the session transcript. |
| `tool-start` | A tool call is about to execute. |
| `tool-result` | A tool completed successfully and emitted a tool message. |
| `tool-error` | Validation failed, the tool threw, or the tool was unknown. |
| `tool-denied` | Policy returned `deny` or `ask`, so the tool did not run. |
| `context-compacted` | `ContextManager` had to summarize older history before the model call. |
| `recovery` | A bounded recovery path was triggered and the engine will continue. |
| `recovery-exhausted` | Recovery hit its retry ceiling and the engine will stop retrying. |
| `model-error` | The model raised an error that was not recoverable. |
| `aborted` | The run was cancelled through an `AbortController`. |
| `stopped` | The engine stopped because `maxTurns` was reached. |

There is no generic `tool-finished` event in the current implementation. Completion events are `tool-result`, `tool-error`, and `tool-denied`.

## Tool definition contract

Tools are declared through `defineTool()`. Useful fields:

| Field | Effect |
| --- | --- |
| `name`, `description`, `inputSchema` | Public tool surface exposed to the model. |
| `searchHint` | Extra keywords used by `tool.search`. |
| `deferred` | Keeps the tool out of the model-visible tool list until discovered. |
| `alwaysLoad` | Forces a tool to remain available even when deferred tools are hidden. |
| `readOnly` | Lets the default risk-aware policy auto-approve it. |
| `destructive` | Causes the default policy to require confirmation. |
| `requiresUserInteraction` | Also causes the default policy to require confirmation. |
| `concurrencySafe` | Allows neighboring calls in the same batch to run concurrently. |
| `interruptBehavior` | Reserved metadata for higher-level orchestration policies. |
| `maxResultChars` | Threshold after which the tool result is persisted to disk. |
| `compactable` | Marks tool output as eligible for transcript compaction. |
| `cancelSiblingsOnError` | Aborts sibling concurrent calls if this tool fails. |
| `validate(input)` | Synchronous preflight validation before policy and execution. |
| `checkPermission({ input, session })` | Tool-specific permission hook layered under the policy object. |
| `execute(context)` | Performs the tool call and returns `{ content, data?, meta? }`. |

## Permission model

`PermissionPolicy` simply allows everything. `RiskAwarePolicy` is the default and applies the following order:

1. explicit deny list
2. explicit ask list
3. tool-specific `checkPermission()`
4. destructive-tool confirmation
5. user-interaction confirmation
6. read-only auto-approval
7. allow

Policy results are normalized to:

- `{ decision: 'allow' }`
- `{ decision: 'ask', reason }`
- `{ decision: 'deny', reason }`

If a tool is denied or requires confirmation, the engine emits `tool-denied` and writes a tool message into the session transcript that explains why the tool did not run.

## Transcript normalization and compaction

The runtime keeps the raw session transcript, but the model sees a normalized view.

Before each model call, the `ContextManager`:

1. strips UI-only and empty assistant messages
2. merges adjacent user messages
3. trims trailing whitespace from message content
4. applies a stable aggregate budget to tool-result text
5. micro-compacts older compactable tool results
6. summarizes older context only if the token estimate still exceeds the configured cap

This ordering is intentional. Tool output is usually the cheapest context to compress while preserving conversational state.

## Session storage

Each session gets a directory under `.tiny-agent/` unless you override `baseDir`.

Typical layout:

```txt
.tiny-agent/
  session_abcd1234/
    tool-results/
      call_xyz.txt
```

When a tool returns more than `maxResultChars`, `ToolResultStore` writes the full payload to disk and replaces the in-transcript message content with:

- a stable `<persisted-output>` marker
- the saved file path
- a truncated preview

That gives the model a durable summary while keeping the full output available for inspection.

## Recovery behavior

The default `RecoveryManager` handles two failure classes:

| Condition | Default behavior |
| --- | --- |
| `ContextOverflowError` | Inject a synthetic recovery note, retry once, then emit `recovery-exhausted`. |
| `stopReason === 'max_output_tokens'` | Escalate the output cap once, then inject a continuation note on the next truncation, then emit `recovery-exhausted` if truncation keeps happening. |

Synthetic recovery notes are inserted as user messages so the next model call can react to them without special casing the model interface.

## Provider adapter notes

`BedrockConverseModel` is the first real provider adapter in the repo. It keeps Bedrock-specific translation at the boundary:

- tool names are aliased to satisfy Bedrock naming rules
- Bedrock `toolUse` and `toolResult` blocks are translated to and from the framework transcript
- raw Bedrock assistant payloads are preserved in message metadata for replay-sensitive turns
- Bedrock-specific errors are normalized into framework errors such as `ContextOverflowError`

That boundary is important. The core runtime should not know how an individual provider formats tool blocks or names stop reasons.

## Public entry points

The main barrel export is [`src/index.js`](../src/index.js). It currently re-exports:

- the core runtime classes
- transcript and prompt helpers
- default policies and recovery helpers
- storage constants used for persisted tool output
- Bedrock adapter utilities

If you want the smallest possible dependency surface, import from the concrete module you need instead of the barrel file.
