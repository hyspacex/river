import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AgentEngine } from '../src/agent.js'
import { ScriptedModel } from '../src/model.js'
import { ToolRegistry } from '../src/registry.js'
import { defineTool } from '../src/tool.js'
import { RiskAwarePolicy } from '../src/policy.js'

function singleToolCallScript(callId, name, input) {
  return [
    {
      text: 'Calling tool.',
      toolCalls: [{ id: callId, name, input }],
      stopReason: 'tool_use',
    },
    {
      text: 'Done.',
      stopReason: 'end_turn',
    },
  ]
}

test('ask decision without a resolver auto-denies and surfaces original decision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'river-ask-'))

  const destructiveTool = defineTool({
    name: 'destructive',
    description: 'Requires approval.',
    destructive: true,
    execute() {
      return { content: 'should not run' }
    },
  })

  const registry = new ToolRegistry([destructiveTool])
  const model = new ScriptedModel(
    singleToolCallScript('c1', 'destructive', { x: 1 }),
  )

  const agent = new AgentEngine({ model, registry, baseDir: root })

  const events = []
  for await (const event of agent.run('do it')) events.push(event)

  const denied = events.find(event => event.type === 'tool-denied')
  assert.ok(denied, 'expected a tool-denied event')
  assert.equal(denied.message.meta.originalDecision, 'ask')
  assert.equal(denied.message.meta.denied, true)

  const permissionRequest = events.find(event => event.type === 'permission-request')
  assert.ok(permissionRequest, 'expected permission-request event')
  assert.equal(permissionRequest.tool.name, 'destructive')
})

test('ask decision with resolver that allows runs the tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'river-ask-allow-'))
  let executed = false

  const destructiveTool = defineTool({
    name: 'destructive',
    description: 'Requires approval.',
    destructive: true,
    execute() {
      executed = true
      return { content: 'ran' }
    },
  })

  const registry = new ToolRegistry([destructiveTool])
  const model = new ScriptedModel(
    singleToolCallScript('c1', 'destructive', { x: 1 }),
  )

  const calls = []
  const permissionResolver = async args => {
    calls.push(args)
    return { decision: 'allow', reason: 'approved by test' }
  }

  const agent = new AgentEngine({
    model,
    registry,
    baseDir: root,
    permissionResolver,
  })

  const events = []
  for await (const event of agent.run('do it')) events.push(event)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].tool.name, 'destructive')
  assert.deepEqual(calls[0].input, { x: 1 })

  const result = events.find(event => event.type === 'tool-result')
  assert.ok(result)
  assert.equal(result.message.content, 'ran')
  assert.equal(executed, true)

  const resolved = events.find(event => event.type === 'permission-resolved')
  assert.ok(resolved)
  assert.equal(resolved.decision, 'allow')
})

test('ask decision with resolver that denies blocks execution with resolver reason', async () => {
  const root = await mkdtemp(join(tmpdir(), 'river-ask-deny-'))
  let executed = false

  const destructiveTool = defineTool({
    name: 'destructive',
    description: 'Requires approval.',
    destructive: true,
    execute() {
      executed = true
      return { content: 'ran' }
    },
  })

  const registry = new ToolRegistry([destructiveTool])
  const model = new ScriptedModel(
    singleToolCallScript('c1', 'destructive', { x: 1 }),
  )

  const agent = new AgentEngine({
    model,
    registry,
    baseDir: root,
    permissionResolver: async () => ({ decision: 'deny', reason: 'user declined' }),
  })

  const events = []
  for await (const event of agent.run('do it')) events.push(event)

  assert.equal(executed, false)

  const denied = events.find(event => event.type === 'tool-denied')
  assert.ok(denied)
  assert.match(denied.message.content, /user declined/)
  assert.equal(denied.message.meta.originalDecision, 'ask')

  const resolved = events.find(event => event.type === 'permission-resolved')
  assert.ok(resolved)
  assert.equal(resolved.decision, 'deny')
})

test('resolver that throws is treated as deny with a clear reason', async () => {
  const root = await mkdtemp(join(tmpdir(), 'river-ask-throw-'))

  const destructiveTool = defineTool({
    name: 'destructive',
    description: 'Requires approval.',
    destructive: true,
    execute() {
      return { content: 'ran' }
    },
  })

  const registry = new ToolRegistry([destructiveTool])
  const model = new ScriptedModel(
    singleToolCallScript('c1', 'destructive', {}),
  )

  const agent = new AgentEngine({
    model,
    registry,
    baseDir: root,
    permissionResolver: async () => {
      throw new Error('resolver boom')
    },
  })

  const events = []
  for await (const event of agent.run('do it')) events.push(event)

  const denied = events.find(event => event.type === 'tool-denied')
  assert.ok(denied)
  assert.match(denied.message.content, /resolver boom/)
})

test('tool with timeoutMs emits tool-error and does not crash the loop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'river-timeout-'))

  const slowTool = defineTool({
    name: 'slow',
    description: 'A slow tool.',
    readOnly: true,
    timeoutMs: 30,
    async execute({ abortSignal }) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 500)
        abortSignal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('aborted'))
        })
      })
      return { content: 'should not surface' }
    },
  })

  const registry = new ToolRegistry([slowTool])
  const model = new ScriptedModel(singleToolCallScript('c1', 'slow', {}))
  const agent = new AgentEngine({
    model,
    registry,
    baseDir: root,
    policy: new RiskAwarePolicy(),
  })

  const events = []
  for await (const event of agent.run('run slow')) events.push(event)

  const error = events.find(event => event.type === 'tool-error')
  assert.ok(error, 'expected tool-error event from timeout')
  assert.equal(error.message.meta.timeout, true)
  assert.equal(error.message.meta.timeoutMs, 30)
  assert.match(error.message.content, /timed out after 30ms/)

  // engine should still complete cleanly
  const assistantMessages = events.filter(
    event => event.type === 'message' && event.message.role === 'assistant',
  )
  assert.equal(assistantMessages.at(-1).message.content, 'Done.')
})

test('tool without timeoutMs is not subject to timeout enforcement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'river-no-timeout-'))

  const tool = defineTool({
    name: 'fast',
    description: 'fast',
    readOnly: true,
    async execute() {
      await new Promise(resolve => setTimeout(resolve, 5))
      return { content: 'ok' }
    },
  })

  const registry = new ToolRegistry([tool])
  const model = new ScriptedModel(singleToolCallScript('c1', 'fast', {}))
  const agent = new AgentEngine({ model, registry, baseDir: root })

  const events = []
  for await (const event of agent.run('run fast')) events.push(event)

  const result = events.find(event => event.type === 'tool-result')
  assert.ok(result)
  assert.equal(result.message.content, 'ok')
})
