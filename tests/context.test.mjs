import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ContextManager } from '../src/context.js'
import { createMessage } from '../src/messages.js'
import { ToolResultStore, CLEARED_TOOL_RESULT_MESSAGE } from '../src/storage.js'

test('large tool results are persisted to disk with a stable preview', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tiny-agent-store-'))
  const store = new ToolResultStore(root)
  const content = 'x'.repeat(5_000)
  const persisted = await store.persistIfLarge(content, {
    toolName: 'read',
    toolCallId: 'call_1',
    maxResultChars: 1_000,
  })

  assert.equal(persisted.persisted, true)
  assert.match(persisted.content, /persisted-output/)
  const file = await readFile(persisted.filePath, 'utf8')
  assert.equal(file.length, 5_000)
})

test('context manager applies a stable tool-result budget and micro-compacts older results', () => {
  const manager = new ContextManager({
    toolResultBudgetChars: 50,
    keepRecentCompactable: 1,
    maxContextTokens: 999_999,
  })

  const session = {
    id: 's1',
    messages: [
      createMessage('user', 'hello'),
      createMessage('tool', 'older-result-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
        toolName: 'search',
        toolCallId: 't1',
        meta: { compactable: true },
      }),
      createMessage('tool', 'newer', {
        toolName: 'search',
        toolCallId: 't2',
        meta: { compactable: true },
      }),
    ],
    discoveredTools: new Set(),
    usage: { inputTokens: 0, outputTokens: 0 },
    replacements: new Map(),
    runtime: {},
  }

  const first = manager.prepare(session)
  const toolMessages = first.messages.filter(message => message.role === 'tool')

  assert.equal(toolMessages.length, 2)
  assert.match(toolMessages[0].content, /Old tool result content cleared/)
  assert.equal(toolMessages[1].content, 'newer')

  const second = manager.prepare(session)
  const secondToolMessages = second.messages.filter(message => message.role === 'tool')
  assert.equal(secondToolMessages[0].content, toolMessages[0].content)
})

test('context manager summarizes older messages when estimate exceeds the cap', () => {
  const manager = new ContextManager({
    toolResultBudgetChars: 999_999,
    keepRecentCompactable: 100,
    maxContextTokens: 5,
  })

  const session = {
    id: 's2',
    messages: [
      createMessage('user', 'one'),
      createMessage('assistant', 'two'),
      createMessage('user', 'three'),
      createMessage('assistant', 'four'),
    ],
    discoveredTools: new Set(),
    usage: { inputTokens: 0, outputTokens: 0 },
    replacements: new Map(),
    runtime: {},
  }

  const prepared = manager.prepare(session)
  assert.equal(prepared.events.length, 1)
  assert.equal(prepared.events[0].type, 'context-compacted')
  assert.equal(prepared.messages[0].role, 'system')
  assert.match(prepared.messages[0].content, /Summary of earlier context/)
  assert.notEqual(prepared.messages[0].content, CLEARED_TOOL_RESULT_MESSAGE)
})
