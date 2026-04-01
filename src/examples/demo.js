import { AgentEngine } from '../agent.js'
import { ScriptedModel } from '../model.js'
import { ToolRegistry } from '../registry.js'
import { defineTool } from '../tool.js'

const calculatorTool = defineTool({
  name: 'calculator',
  description: 'Evaluate a basic arithmetic expression.',
  searchHint: 'math arithmetic compute numbers',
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
      throw new Error('expression must be a string')
    }
  },
  execute({ input }) {
    if (!/^[0-9+\-*/ ().]+$/.test(input.expression)) {
      throw new Error('Only simple arithmetic is allowed in the demo.')
    }
    const value = Function(`"use strict"; return (${input.expression})`)()
    return {
      content: `Result: ${value}`,
      data: { value },
    }
  },
})

const noteTool = defineTool({
  name: 'note.write',
  description: 'Store a note in session memory.',
  searchHint: 'remember save note memo',
  deferred: true,
  destructive: true,
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string' },
    },
    required: ['text'],
  },
  validate(input) {
    if (typeof input.text !== 'string' || input.text.trim() === '') {
      throw new Error('text is required')
    }
  },
  execute({ input, session }) {
    session.runtime.notes ??= []
    session.runtime.notes.push(input.text)
    return {
      content: `Saved note: ${input.text}`,
      data: { count: session.runtime.notes.length },
    }
  },
})

const registry = new ToolRegistry([calculatorTool, noteTool])

const model = new ScriptedModel([
  {
    text: 'I need the calculator schema first.',
    toolCalls: [
      {
        id: 'call_tool_search',
        name: 'tool.search',
        input: { query: 'math arithmetic', maxResults: 5 },
      },
    ],
    stopReason: 'tool_use',
  },
  request => {
    const calculatorIsLoaded = request.tools.some(tool => tool.name === 'calculator')
    if (!calculatorIsLoaded) {
      throw new Error('Expected calculator to be loaded after tool.search.')
    }
    return {
      text: 'Now I can calculate it.',
      toolCalls: [
        {
          id: 'call_calculator',
          name: 'calculator',
          input: { expression: '2 * (3 + 4)' },
        },
      ],
      stopReason: 'tool_use',
    }
  },
  {
    text: 'The answer is 14.',
    stopReason: 'end_turn',
  },
])

const agent = new AgentEngine({
  model,
  registry,
  baseDir: new URL('../../.demo-data/', import.meta.url).pathname,
})

const run = agent.run('What is 2 * (3 + 4)?')

for await (const event of run) {
  switch (event.type) {
    case 'message':
      console.log(`\n[${event.message.role}] ${event.message.content}`)
      if (event.message.toolCalls?.length) {
        console.log(`tool calls: ${event.message.toolCalls.map(call => call.name).join(', ')}`)
      }
      break
    case 'tool-start':
      console.log(`→ starting ${event.call.name}`)
      break
    case 'tool-result':
      console.log(`← finished ${event.call.name}: ${event.message.content}`)
      break
    case 'tool-error':
      console.log(`× ${event.call.name} failed: ${event.message.content}`)
      break
    case 'tool-denied':
      console.log(`! ${event.call.name} denied: ${event.message.content}`)
      break
    case 'context-compacted':
      console.log(`~ compacted context with strategy=${event.strategy}`)
      break
    case 'recovery':
      console.log(`! recovery path: ${event.reason}`)
      break
    case 'stopped':
      console.log(`stopped: ${event.reason}`)
      break
    default:
      break
  }
}
