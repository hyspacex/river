import { AgentEngine } from '../agent.js'
import { BedrockConverseModel } from '../providers/bedrock.js'
import { ToolRegistry } from '../registry.js'
import { defineTool } from '../tool.js'

const mathEvalTool = defineTool({
  name: 'math.eval',
  description: 'Evaluate a simple arithmetic expression.',
  searchHint: 'math arithmetic numbers calculate expression',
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
    if (typeof input.expression !== 'string' || input.expression.trim() === '') {
      throw new Error('expression is required')
    }
  },
  execute({ input }) {
    if (!/^[0-9+\-*/ ().]+$/.test(input.expression)) {
      throw new Error('Only basic arithmetic is supported in the Bedrock example.')
    }

    const value = Function(`"use strict"; return (${input.expression})`)()
    return {
      content: `Result: ${value}`,
      data: { value },
    }
  },
})

const registry = new ToolRegistry([mathEvalTool])

const model = new BedrockConverseModel({
  modelId: process.env.BEDROCK_MODEL_ID,
  region: process.env.AWS_REGION,
  temperature: 0.1,
})

const agent = new AgentEngine({ model, registry })
const input = process.argv.slice(2).join(' ') || 'What is 12 * (7 + 1)? Use tools if needed.'

const run = agent.run(input)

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
    case 'recovery-exhausted':
      console.log(`x recovery exhausted: ${event.reason}`)
      break
    case 'model-error':
      console.error(event.error)
      break
    default:
      break
  }
}
