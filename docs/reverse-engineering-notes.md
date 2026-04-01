# Reverse-engineering notes

This file captures the architectural lessons that shaped River. It is background material, not API reference. For current runtime behavior, see the [runtime guide](./runtime-guide.md).

The original source studied for this repo appeared to be the Claude Code CLI codebase. The most useful files for architectural understanding were:

- `src/Tool.ts`
- `src/tools.ts`
- `src/utils/systemPrompt.ts`
- `src/constants/prompts.ts`
- `src/utils/messages.ts`
- `src/query.ts`
- `src/QueryEngine.ts`
- `src/services/compact/autoCompact.ts`
- `src/services/compact/microCompact.ts`
- `src/services/compact/prompt.ts`
- `src/utils/toolResultStorage.ts`
- `src/services/tools/toolExecution.ts`
- `src/services/tools/toolOrchestration.ts`
- `src/tools/ToolSearchTool/*`

## Key takeaways

### Tool contract

The source tool contract is not just `execute(input)`. It also carries:

- enablement gates
- concurrency hints
- read-only vs destructive hints
- permission checks
- prompt text
- schemas
- UI/rendering helpers
- interrupt behavior
- deferral/lazy-loading hints

That is why River keeps metadata-rich tools.

### Deterministic tool pool assembly

The source centralizes tool assembly, permission filtering, and dedupe in one place. It also sorts tools to keep prompt caching stable. That is why `ToolRegistry` returns tools in name order and keeps built-ins deterministic.

### Lazy tool loading

The source uses a `ToolSearchTool` that returns full schemas only when needed. That is why River bakes in `tool.search` and supports `deferred` tools.

### Prompt architecture

The source splits its prompt into stable sections and dynamic sections with an explicit boundary. That is why `PromptBuilder` does the same.

### Transcript normalization

The source does not send its raw message array to the model. It normalizes heavily. River keeps a reduced version of that idea in `messages.js` and `context.js`.

### Layered context management

The source uses several layers:

1. Persist very large tool results
2. Enforce a tool-result budget
3. Micro-compact older tool results
4. Summarize old conversation

River keeps the same layered order.

### Recovery paths

The source has explicit, bounded recovery logic for prompt overflow and max output token issues. River preserves that as a `RecoveryManager`.

### Session lifecycle vs UI

The source separates session state (`QueryEngine`) from UI concerns. River follows that pattern by streaming events from `AgentEngine` instead of embedding a UI.

## Distilled design rules

These are the rules that felt most worth carrying forward into a generic framework:

1. Prefer invariants over cleverness.
2. Keep the tool layer metadata-rich.
3. Keep the transcript writable but the model view normalized.
4. Spend most context work on tool outputs first.
5. Treat lazy tool activation as a context optimization.
6. Separate policy from execution.
7. Make retries explicit and finite.
8. Keep session state independent from presentation.

## What not to copy wholesale

A lot of the source complexity is product complexity, not core-agent complexity:

- many feature flags
- large UI/rendering layer
- MCP integration details
- coding-specific tools
- product-specific analytics and experiments
- edge-case handling for many internal modes

Those should remain outer layers, not part of the minimal core.

## Provider adapter note

Adding a real provider confirmed another important design lesson: provider adapters should normalize transcript shape and stop reasons at the boundary instead of leaking provider-specific quirks into the core loop. Bedrock, for example, separates `system` prompts from conversation messages, folds tool results into `user` messages, and restricts tool names to a narrower pattern than the framework uses internally.

Those mismatches belong in the adapter, not in `AgentEngine`.
