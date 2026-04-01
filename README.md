# Tiny Agent Framework

This is a small, generic agent runtime distilled from the strongest design ideas in a much larger coding-agent CLI codebase. The goal is not to clone that product. The goal is to keep the good instincts:

- deterministic prompt and tool assembly
- lazy tool activation for large tool catalogs
- context pressure valves instead of one giant truncation step
- explicit permission policy
- concurrency-aware tool execution
- bounded recovery paths for context overflow and output truncation
- a clean separation between session state, runtime, and UI

The result is a framework that stays simple in the spirit of Pi: a tiny core, optional behaviors, and extension points instead of a giant monolith.

## What was learned from the source

The biggest lesson is that robustness does **not** come from a smarter main loop. It comes from a handful of careful invariants around the loop.

### 1. The tool contract is richer than "function calling"
The source treats a tool as execution + policy + prompt surface + UI metadata + scheduling hints. That is why this framework keeps:

- `readOnly`, `destructive`, `requiresUserInteraction`
- `concurrencySafe`
- `deferred` and `alwaysLoad`
- `maxResultChars`
- `validate()` and `checkPermission()`

A generic agent benefits from the same metadata even outside coding tasks.

### 2. Tool discovery should be lazy
When the tool set gets large, do not dump every schema into the initial context. This framework includes a built-in `tool.search` capability that exposes only deferred tool names first, then loads full schemas when the model asks for them.

### 3. Raw transcript is not model transcript
The source normalizes messages aggressively before each API request. This framework keeps a smaller version of that idea:

- strip UI-only messages
- strip empty assistant messages
- merge adjacent user messages
- compact older tool results before they dominate context

### 4. Context management should be layered
The source uses several pressure valves. This framework keeps the same structure in miniature:

- persist oversized tool output to disk and replace it with a stable preview
- enforce an aggregate tool-result budget
- micro-compact older compactable tool results
- summarize older context when the transcript still gets too large

### 5. Prompt assembly should be stable
The source is very deliberate about keeping cache-stable prompt sections separate from runtime-varying sections. This framework does the same with a static prompt prefix and a dynamic tail separated by a boundary marker.

### 6. Recovery needs a state machine, not ad hoc retries
The source has explicit paths for prompt-too-long, output truncation, stop-hook loops, and similar failure modes. This framework keeps two recoveries:

- context overflow → inject a synthetic recovery note and compact
- max output tokens → first escalate the output cap once, then inject a continuation note

Both are bounded.

## Framework shape

```txt
src/
  agent.js         main orchestration loop
  context.js       normalization, budgets, micro-compaction, summarization
  executor.js      permission-aware tool execution and concurrency batching
  messages.js      transcript helpers
  model.js         provider interface + scripted model for tests/demos
  policy.js        permission policy
  prompt.js        cache-stable prompt assembly
  recovery.js      bounded recovery manager
  registry.js      deterministic registry + deferred-tool discovery
  storage.js       large tool result offloading
  tool.js          tool contract
```

## Design choices that were intentionally kept

The framework preserves the following ideas from the source architecture:

- tools are sorted deterministically
- deferred tools do not enter context until discovered
- old tool outputs are a first-class compaction target
- session state is separate from UI
- permission checks are policy-driven
- concurrency is tool-aware instead of "parallel everything"
- recovery behavior is explicit and bounded

## Design choices that were intentionally dropped

To keep the core small, this version leaves out product-specific complexity:

- no product UI or terminal rendering layer
- no feature-flag system
- no MCP integration
- no custom hook lifecycle yet
- no provider SDK zoo yet beyond the first Bedrock adapter
- no coding-specific assumptions in the core

Those can all be added as outer layers.

## Quick example

```js
import { AgentEngine, ScriptedModel, ToolRegistry, defineTool } from './src/index.js'

const calculator = defineTool({
  name: 'calculator',
  description: 'Evaluate arithmetic expressions.',
  deferred: true,
  readOnly: true,
  concurrencySafe: true,
  inputSchema: {
    type: 'object',
    properties: { expression: { type: 'string' } },
    required: ['expression'],
  },
  validate(input) {
    if (typeof input.expression !== 'string') throw new Error('expression is required')
  },
  execute({ input }) {
    return { content: `Result: ${Function(`return (${input.expression})`)()}` }
  },
})

const registry = new ToolRegistry([calculator])

const model = new ScriptedModel([
  {
    text: 'Need the calculator schema first.',
    toolCalls: [{ id: '1', name: 'tool.search', input: { query: 'math' } }],
    stopReason: 'tool_use',
  },
  {
    text: 'Now I can use calculator.',
    toolCalls: [{ id: '2', name: 'calculator', input: { expression: '2 + 2' } }],
    stopReason: 'tool_use',
  },
  { text: 'The answer is 4.', stopReason: 'end_turn' },
])

const agent = new AgentEngine({ model, registry })

for await (const event of agent.run('What is 2 + 2?')) {
  console.log(event.type)
}
```

There is also a runnable demo in `src/examples/demo.js`.

## Built-in provider: Amazon Bedrock

The framework now ships with a real provider adapter: `BedrockConverseModel`. It targets Bedrock's `Converse` API and keeps the core model contract unchanged.

```js
import { AgentEngine, BedrockConverseModel, ToolRegistry, defineTool } from './src/index.js'

const searchTool = defineTool({
  name: 'web.search',
  description: 'Search a knowledge source for a query.',
  deferred: true,
  readOnly: true,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
    },
    required: ['query'],
  },
  async execute({ input }) {
    return {
      content: `Pretend search results for: ${input.query}`,
      data: { hits: [] },
    }
  },
})

const agent = new AgentEngine({
  model: new BedrockConverseModel({
    modelId: process.env.BEDROCK_MODEL_ID,
    region: process.env.AWS_REGION,
    temperature: 0.2,
  }),
  registry: new ToolRegistry([searchTool]),
})
```

### Why Bedrock needs a thin translation layer

Bedrock's `Converse` API is close to the framework's internal model contract, but not identical. The adapter handles the important impedance mismatches for you:

- system prompts are sent in Bedrock's separate `system` field
- tool results are folded back into `user` messages as `toolResult` blocks
- Bedrock tool names have stricter naming rules, so framework tool names are aliased deterministically and mapped back on the way out
- `tool.search` exact-name queries are translated between framework names and Bedrock-safe aliases
- Bedrock stop reasons like `max_tokens` are normalized to the framework's recovery flow
- raw Bedrock assistant message payloads are preserved in transcript metadata so future turns can replay provider-specific blocks

There is also a Bedrock example in `src/examples/bedrock.js`.

### Bedrock caveat

If you deliberately enable Bedrock reasoning modes that require exact replay of prior messages, avoid aggressive history rewriting. This framework preserves raw Bedrock assistant payloads, but summary-based compaction still changes older context by design.

## How to extend it

A good next step is to keep the core exactly as it is and add thin outer layers:

1. Provider adapters:
   - `OpenAIResponsesClient`
   - `AnthropicMessagesClient`
   - `GeminiModelClient`

2. Hook layer:
   - pre-model
   - pre-tool
   - post-tool
   - on-recovery
   - on-compaction

3. Better summarization:
   - swap the heuristic summarizer for an LLM summarizer or structured memory store

4. Policy escalation:
   - replace `ask` decisions with a callback into your CLI, web app, or orchestrator

5. Extension loading:
   - load tools and policies from files, skills, or packages

## Why this is generic instead of coding-specific

The core never assumes files, git, shell, code edits, or repositories. The only coding-agent ideas that survive are the ones that generalize well:

- metadata-rich tools
- lazy tool catalogs
- durable session state
- compactable transcripts
- bounded recovery
- deterministic prompt construction

That is the part worth borrowing.
