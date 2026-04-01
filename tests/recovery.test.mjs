import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AgentEngine } from '../src/agent.js'
import { ScriptedModel, ContextOverflowError } from '../src/model.js'
import { ToolRegistry } from '../src/registry.js'

test('context overflow triggers a bounded recovery note and retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tiny-agent-recovery-'))
  const model = new ScriptedModel([
    new ContextOverflowError('too big'),
    request => {
      const lastUser = request.messages.filter(message => message.role === 'user').at(-1)
      assert.match(lastUser.content, /Context overflow hit/)
      return {
        text: 'Recovered after compaction.',
        stopReason: 'end_turn',
      }
    },
  ])

  const agent = new AgentEngine({
    model,
    registry: new ToolRegistry(),
    baseDir: root,
  })

  const events = []
  for await (const event of agent.run('hello')) {
    events.push(event)
  }

  const recovery = events.find(event => event.type === 'recovery')
  assert.equal(recovery.reason, 'context_overflow')

  const finalAssistant = events
    .filter(event => event.type === 'message' && event.message.role === 'assistant')
    .at(-1)

  assert.equal(finalAssistant.message.content, 'Recovered after compaction.')
})

test('max_output_tokens escalates once, then injects a continuation note on the next truncation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tiny-agent-maxout-'))
  const model = new ScriptedModel([
    {
      text: 'Long answer chunk 1',
      stopReason: 'max_output_tokens',
    },
    request => {
      assert.equal(request.maxOutputTokens, 64_000)
      return {
        text: 'Long answer chunk 1b',
        stopReason: 'max_output_tokens',
      }
    },
    request => {
      const lastUser = request.messages.filter(message => message.role === 'user').at(-1)
      assert.match(lastUser.content, /Output token limit hit/)
      return {
        text: 'Long answer chunk 2',
        stopReason: 'end_turn',
      }
    },
  ])

  const agent = new AgentEngine({
    model,
    registry: new ToolRegistry(),
    baseDir: root,
  })

  const events = []
  for await (const event of agent.run('tell me a long story')) {
    events.push(event)
  }

  const recoveryEvents = events.filter(event => event.type === 'recovery')
  assert.deepEqual(
    recoveryEvents.map(event => event.reason),
    ['max_output_tokens_escalated', 'max_output_tokens_continue'],
  )

  const assistantMessages = events
    .filter(event => event.type === 'message' && event.message.role === 'assistant')
    .map(event => event.message.content)

  assert.deepEqual(assistantMessages, ['Long answer chunk 1', 'Long answer chunk 1b', 'Long answer chunk 2'])
})
