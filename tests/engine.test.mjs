import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AgentEngine } from '../src/agent.js'
import { ScriptedModel } from '../src/model.js'
import { ToolRegistry } from '../src/registry.js'
import { defineTool } from '../src/tool.js'

test('agent can discover a deferred tool, execute it, and finish', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tiny-agent-engine-'))

  const calculator = defineTool({
    name: 'calculator',
    description: 'Evaluate arithmetic',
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
    execute({ input }) {
      return { content: `Result: ${Function(`return (${input.expression})`)()}` }
    },
  })

  const registry = new ToolRegistry([calculator])

  const model = new ScriptedModel([
    {
      text: 'Fetch the tool schema first.',
      toolCalls: [
        {
          id: 'call_search',
          name: 'tool.search',
          input: { query: 'math arithmetic' },
        },
      ],
      stopReason: 'tool_use',
    },
    request => {
      assert.ok(request.tools.some(tool => tool.name === 'calculator'))
      return {
        text: 'Now calculate.',
        toolCalls: [
          {
            id: 'call_calculator',
            name: 'calculator',
            input: { expression: '6 * 7' },
          },
        ],
        stopReason: 'tool_use',
      }
    },
    {
      text: 'The answer is 42.',
      stopReason: 'end_turn',
    },
  ])

  const agent = new AgentEngine({
    model,
    registry,
    baseDir: root,
  })

  const events = []
  for await (const event of agent.run('What is 6 * 7?')) {
    events.push(event)
  }

  const assistantMessages = events
    .filter(event => event.type === 'message' && event.message.role === 'assistant')
    .map(event => event.message.content)

  const toolMessages = events
    .filter(event => event.type === 'tool-result')
    .map(event => event.message.content)

  assert.deepEqual(assistantMessages, [
    'Fetch the tool schema first.',
    'Now calculate.',
    'The answer is 42.',
  ])

  assert.equal(toolMessages[0].includes('calculator'), true)
  assert.equal(toolMessages[1], 'Result: 42')
})
