import test from 'node:test'
import assert from 'node:assert/strict'
import { AgentEngine } from '../src/agent.js'
import { createMessage } from '../src/messages.js'
import { RecoveryManager } from '../src/recovery.js'
import {
  BedrockConverseModel,
  buildBedrockToolNameMap,
  parseBedrockConverseResponse,
} from '../src/providers/bedrock.js'
import { ToolRegistry } from '../src/registry.js'
import { defineTool } from '../src/tool.js'
import { ContextOverflowError } from '../src/model.js'

function makeTool(name, description = name) {
  return defineTool({
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        query: { type: 'string' },
      },
    },
    execute() {
      return { content: 'ok' }
    },
  })
}

test('Bedrock request serialization aliases tool names and folds tool results into user messages', async () => {
  const toolSearch = makeTool('tool.search', 'Fetch deferred tool schemas by name or keywords.')
  const noteWrite = makeTool('note.write', 'Write a note into memory.')

  const model = new BedrockConverseModel({ modelId: 'amazon.nova-lite-v1:0' })

  const searchResultData = {
    tools: [
      {
        name: 'note.write',
        description: 'Write a note into memory.',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
      },
    ],
  }

  const request = {
    allTools: [toolSearch, noteWrite],
    tools: [toolSearch],
    messages: [
      createMessage(
        'system',
        'Deferred tools available by name only until fetched with tool.search:\nnote.write',
        { meta: { prompt: true } },
      ),
      createMessage('user', 'Please remember hello.'),
      createMessage('assistant', 'Need the schema first.', {
        toolCalls: [
          {
            id: 'call_search',
            name: 'tool.search',
            input: { query: 'select:note.write' },
          },
        ],
      }),
      createMessage('tool', JSON.stringify(searchResultData), {
        toolName: 'tool.search',
        toolCallId: 'call_search',
        meta: { data: searchResultData },
      }),
    ],
  }

  const { params, toolNameMap } = model.toRequest(request)
  const searchAlias = toolNameMap.originalToBedrock.get('tool.search')
  const noteAlias = toolNameMap.originalToBedrock.get('note.write')

  assert.equal(searchAlias !== 'tool.search', true)
  assert.equal(noteAlias !== 'note.write', true)
  assert.match(searchAlias, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
  assert.match(noteAlias, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/)

  assert.equal(params.toolConfig.tools[0].toolSpec.name, searchAlias)
  assert.equal(params.system[0].text.includes(searchAlias), true)
  assert.equal(params.system[0].text.includes(noteAlias), true)

  assert.equal(params.messages[1].role, 'assistant')
  assert.deepEqual(params.messages[1].content[1], {
    toolUse: {
      toolUseId: 'call_search',
      name: searchAlias,
      input: { query: 'select:note.write' },
    },
  })

  assert.equal(params.messages[2].role, 'user')
  assert.deepEqual(params.messages[2].content[0], {
    toolResult: {
      toolUseId: 'call_search',
      content: [{ json: { tools: [{ ...searchResultData.tools[0], name: noteAlias }] } }],
    },
  })
})

test('Bedrock response parsing maps tool aliases back to framework names', async () => {
  const toolSearch = makeTool('tool.search')
  const noteWrite = makeTool('note.write')
  const toolNameMap = buildBedrockToolNameMap([toolSearch, noteWrite])
  const searchAlias = toolNameMap.originalToBedrock.get('tool.search')
  const noteAlias = toolNameMap.originalToBedrock.get('note.write')

  const parsed = parseBedrockConverseResponse(
    {
      stopReason: 'tool_use',
      output: {
        message: {
          role: 'assistant',
          content: [
            { text: 'I need to do two things.' },
            {
              toolUse: {
                toolUseId: 'a1',
                name: searchAlias,
                input: { query: `select:${noteAlias}` },
              },
            },
            {
              toolUse: {
                toolUseId: 'a2',
                name: noteAlias,
                input: { text: 'hello' },
              },
            },
          ],
        },
      },
      usage: { inputTokens: 11, outputTokens: 7 },
    },
    { toolNameMap },
  )

  assert.equal(parsed.text, 'I need to do two things.')
  assert.equal(parsed.stopReason, 'tool_use')
  assert.deepEqual(parsed.usage, { inputTokens: 11, outputTokens: 7 })
  assert.deepEqual(parsed.toolCalls, [
    { id: 'a1', name: 'tool.search', input: { query: 'select:note.write' } },
    { id: 'a2', name: 'note.write', input: { text: 'hello' } },
  ])
  assert.equal(parsed.modelPayload.provider, 'bedrock')
})

test('Bedrock adapter normalizes max_tokens and forwards params through sendConverse', async () => {
  let capturedParams
  const model = new BedrockConverseModel({
    modelId: 'amazon.nova-lite-v1:0',
    temperature: 0.3,
    sendConverse: async params => {
      capturedParams = params
      return {
        stopReason: 'max_tokens',
        output: {
          message: {
            role: 'assistant',
            content: [{ text: 'Partial answer' }],
          },
        },
        usage: { inputTokens: 21, outputTokens: 13 },
      }
    },
  })

  const result = await model.complete({
    messages: [createMessage('user', 'Hello')],
    tools: [],
    allTools: [],
    maxOutputTokens: 1234,
  })

  assert.equal(capturedParams.modelId, 'amazon.nova-lite-v1:0')
  assert.equal(capturedParams.inferenceConfig.maxTokens, 1234)
  assert.equal(capturedParams.inferenceConfig.temperature, 0.3)
  assert.equal(result.text, 'Partial answer')
  assert.equal(result.stopReason, 'max_output_tokens')
})

test('Bedrock adapter inserts a cachePoint between static and dynamic prompt when caching is enabled', async () => {
  let capturedParams
  const model = new BedrockConverseModel({
    modelId: 'amazon.nova-lite-v1:0',
    enablePromptCaching: true,
    sendConverse: async params => {
      capturedParams = params
      return {
        stopReason: 'end_turn',
        output: { message: { role: 'assistant', content: [{ text: 'hi' }] } },
      }
    },
  })

  const systemMessage = createMessage('system', 'full prompt text', {
    synthetic: true,
    meta: {
      prompt: true,
      staticPrompt: 'You are a helpful agent.',
      dynamicPrompt: 'Session id: abc\nDeferred tools: none',
    },
  })

  await model.complete({
    messages: [systemMessage, createMessage('user', 'hello')],
    systemPrompt: {
      staticPrompt: 'You are a helpful agent.',
      dynamicPrompt: 'Session id: abc\nDeferred tools: none',
    },
    tools: [],
    allTools: [],
    maxOutputTokens: 100,
  })

  const system = capturedParams.system
  assert.equal(system.length, 3)
  assert.equal(system[0].text, 'You are a helpful agent.')
  assert.deepEqual(system[1], { cachePoint: { type: 'default' } })
  assert.equal(system[2].text, 'Session id: abc\nDeferred tools: none')
})

test('Bedrock adapter does not emit a cachePoint when caching is disabled (default)', async () => {
  let capturedParams
  const model = new BedrockConverseModel({
    modelId: 'amazon.nova-lite-v1:0',
    sendConverse: async params => {
      capturedParams = params
      return {
        stopReason: 'end_turn',
        output: { message: { role: 'assistant', content: [{ text: 'hi' }] } },
      }
    },
  })

  const systemMessage = createMessage('system', 'the whole system prompt', {
    synthetic: true,
    meta: {
      prompt: true,
      staticPrompt: 'You are a helpful agent.',
      dynamicPrompt: 'Session id: abc',
    },
  })

  await model.complete({
    messages: [systemMessage, createMessage('user', 'hello')],
    tools: [],
    allTools: [],
    maxOutputTokens: 100,
  })

  const system = capturedParams.system
  assert.equal(system.length, 1)
  assert.equal(system[0].text, 'the whole system prompt')
  for (const block of system) {
    assert.equal(block.cachePoint, undefined)
  }
})

test('Bedrock parser surfaces model context overflow as ContextOverflowError', async () => {
  assert.throws(
    () =>
      parseBedrockConverseResponse({
        stopReason: 'model_context_window_exceeded',
        output: { message: { role: 'assistant', content: [] } },
      }),
    ContextOverflowError,
  )
})

test('AgentEngine preserves modelPayload-only assistant messages across retries', async () => {
  let calls = 0

  const model = {
    async complete(request) {
      calls += 1
      if (calls === 1) {
        return {
          text: '',
          toolCalls: [],
          stopReason: 'max_output_tokens',
          modelPayload: {
            provider: 'bedrock',
            message: {
              role: 'assistant',
              content: [{ reasoningText: { text: 'internal', signature: 'abc' } }],
            },
          },
        }
      }

      const preserved = request.messages.find(
        message =>
          message.role === 'assistant' &&
          message.meta?.modelPayload?.provider === 'bedrock',
      )

      assert.ok(preserved)

      return {
        text: 'Done.',
        toolCalls: [],
        stopReason: 'end_turn',
      }
    },
  }

  const agent = new AgentEngine({
    model,
    registry: new ToolRegistry([]),
    recovery: new RecoveryManager({ maxOutputRetries: 1 }),
  })

  const messages = []
  for await (const event of agent.run('Continue.')) {
    if (event.type === 'message' && event.message.role === 'assistant') {
      messages.push(event.message)
    }
  }

  assert.equal(calls, 2)
  assert.equal(messages[0].meta.modelPayload.provider, 'bedrock')
  assert.equal(messages.at(-1).content, 'Done.')
})
