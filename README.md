# River

River is a tiny agent framework for building tool-using LLM runtimes without dragging in a full product stack. The repo keeps the parts that generalize well from larger coding-agent systems:

- metadata-rich tools instead of bare function calls
- lazy tool discovery for large catalogs
- transcript normalization before model calls
- layered context compaction instead of one blunt truncation step
- explicit permission policy
- bounded recovery for context overflow and output truncation

The package in this repository is currently named `tiny-agent-framework` and remains `"private": true` in `package.json`. The repository is public; the package is not published to npm.

## What is in the repo

River is intentionally small:

- `AgentEngine` orchestrates the model loop and session lifecycle.
- `ToolRegistry` keeps tool assembly deterministic and supports deferred tool loading.
- `ToolExecutor` handles permission checks, validation, and concurrency-aware execution.
- `ContextManager` normalizes history, budgets tool output, micro-compacts older results, and falls back to summary compaction.
- `RecoveryManager` keeps retries explicit and bounded.
- `BedrockConverseModel` shows how to adapt a real provider without leaking provider quirks into the core runtime.

## Getting started

River targets Node.js 18+ and uses ESM.

```bash
npm install
npm test
npm run demo
```

The demo uses a scripted model, so it runs without external credentials.

### Run the Bedrock example

Install dependencies, then provide AWS credentials plus the two runtime variables used by the example:

```bash
export AWS_REGION=us-east-1
export BEDROCK_MODEL_ID=anthropic.claude-3-5-sonnet-20241022-v2:0
npm run demo:bedrock -- "What is 12 * (7 + 1)? Use tools if needed."
```

The Bedrock adapter loads `@aws-sdk/client-bedrock-runtime` lazily, so the framework core still stays provider-agnostic.

## Quick start

```js
import {
  AgentEngine,
  ScriptedModel,
  ToolRegistry,
  defineTool,
} from './src/index.js'

const calculator = defineTool({
  name: 'calculator',
  description: 'Evaluate arithmetic expressions.',
  searchHint: 'math arithmetic numbers',
  deferred: true,
  readOnly: true,
  concurrencySafe: true,
  inputSchema: {
    type: 'object',
    properties: {
      expression: { type: 'string' },
    },
    required: ['expression'],
  },
  validate(input) {
    if (typeof input.expression !== 'string') {
      throw new Error('expression is required')
    }
  },
  execute({ input }) {
    if (!/^[0-9+\-*/ ().]+$/.test(input.expression)) {
      throw new Error('Only basic arithmetic is allowed.')
    }

    const value = Function(`"use strict"; return (${input.expression})`)()
    return {
      content: `Result: ${value}`,
      data: { value },
    }
  },
})

const registry = new ToolRegistry([calculator])

const model = new ScriptedModel([
  {
    text: 'I need the calculator schema first.',
    toolCalls: [{ id: '1', name: 'tool.search', input: { query: 'math' } }],
    stopReason: 'tool_use',
  },
  {
    text: 'Now I can calculate it.',
    toolCalls: [{ id: '2', name: 'calculator', input: { expression: '2 * (3 + 4)' } }],
    stopReason: 'tool_use',
  },
  {
    text: 'The answer is 14.',
    stopReason: 'end_turn',
  },
])

const agent = new AgentEngine({ model, registry })

for await (const event of agent.run('What is 2 * (3 + 4)?')) {
  if (event.type === 'message') {
    console.log(`[${event.message.role}] ${event.message.content}`)
  }

  if (event.type === 'tool-result') {
    console.log(`${event.call.name}: ${event.message.content}`)
  }
}
```

Two details matter here:

- `tool.search` is injected automatically if the registry does not already include it.
- Deferred tools stay out of the model-facing tool list until the model discovers them.

## Default runtime behavior

| Component | Default behavior |
| --- | --- |
| `ToolRegistry` | Sorts tools by name for deterministic assembly. |
| `AgentEngine` | Adds `tool.search` automatically and stores sessions under `.tiny-agent/` by default. |
| `RiskAwarePolicy` | Auto-approves read-only tools, asks before destructive tools, and asks before tools that require user interaction. |
| `ContextManager` | Applies a stable tool-result budget, micro-compacts older tool outputs, and summarizes old context only when needed. |
| `RecoveryManager` | Retries once on context overflow and handles `max_output_tokens` with one output-cap escalation before continuation notes. |

## Core ideas

### 1. Tools should carry policy and execution metadata

River tools are more than `execute(input)`. A tool can declare:

- `readOnly`, `destructive`, `requiresUserInteraction`
- `concurrencySafe`
- `deferred` and `alwaysLoad`
- `maxResultChars`
- `compactable`
- `validate()` and `checkPermission()`

That keeps permissioning, prompt exposure, and execution behavior attached to the tool definition instead of scattering them across the runtime.

### 2. Discovery should be lazy

Large tool catalogs destroy context efficiency if every schema is always present. River treats deferred tools as first-class and exposes a small built-in `tool.search` tool so the model can request full schemas only when needed.

### 3. Raw transcript and model transcript are different things

The engine stores a raw session transcript, but normalizes messages before each model call:

- UI-only messages are stripped.
- Empty assistant messages are removed unless they carry tool calls or preserved provider payload.
- Adjacent user messages are merged.
- Older tool results are the first compaction target.

### 4. Recovery should be explicit and finite

Instead of ad hoc retries, River models recovery as a bounded state machine:

- context overflow injects a synthetic recovery note and retries
- output truncation first escalates the output cap, then injects a continuation note
- exhausted recovery paths emit explicit terminal events

## Session storage

By default, `AgentEngine` stores runtime artifacts under `.tiny-agent/` in the current working directory:

- one `session_*` directory per session
- a `tool-results/` directory when large tool outputs are persisted to disk

Large tool outputs are replaced in the transcript with a stable preview block that points at the saved file. This keeps the transcript usable without discarding the full output.

## Bedrock support

`BedrockConverseModel` adapts Amazon Bedrock's `Converse` API to the framework contract. The adapter handles:

- separate Bedrock `system` prompts
- folding tool results back into `user` messages as Bedrock `toolResult` blocks
- deterministic aliasing for framework tool names that do not satisfy Bedrock's naming rules
- normalization of provider stop reasons and errors into the framework recovery flow
- preservation of raw Bedrock assistant payloads in transcript metadata for replay-sensitive turns

If you deliberately enable reasoning modes that require exact replay of prior provider messages, be conservative with aggressive history rewriting because summary compaction changes old context by design.

## Repository layout

```txt
src/
  agent.js
  context.js
  executor.js
  messages.js
  model.js
  policy.js
  prompt.js
  recovery.js
  registry.js
  storage.js
  tool.js
  providers/bedrock.js
  examples/
tests/
docs/
```

## Further reading

- [Runtime guide](./docs/runtime-guide.md)
- [Reverse-engineering notes](./docs/reverse-engineering-notes.md)

## Non-goals

River is intentionally not a full product shell. It does not currently include:

- a UI or terminal renderer
- MCP integration
- a large provider SDK matrix
- hook/plugin infrastructure
- coding-specific assumptions in the core runtime

Those can be added as outer layers if you need them, but the current repo is optimized for a small, inspectable core.
