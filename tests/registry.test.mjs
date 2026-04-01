import test from 'node:test'
import assert from 'node:assert/strict'
import { ToolRegistry, createToolSearchTool } from '../src/registry.js'
import { defineTool } from '../src/tool.js'

test('registry sorts deterministically and loads deferred tools only when discovered', () => {
  const registry = new ToolRegistry([
    defineTool({
      name: 'beta',
      description: 'beta tool',
      deferred: true,
      execute() {
        return { content: 'ok' }
      },
    }),
    defineTool({
      name: 'alpha',
      description: 'alpha tool',
      execute() {
        return { content: 'ok' }
      },
    }),
  ])

  registry.add(createToolSearchTool(registry))

  const loadedBefore = registry.listLoaded(new Set()).map(tool => tool.name)
  assert.deepEqual(loadedBefore, ['alpha', 'tool.search'])

  const loadedAfter = registry.listLoaded(new Set(['beta'])).map(tool => tool.name)
  assert.deepEqual(loadedAfter, ['alpha', 'beta', 'tool.search'])
})

test('tool.search supports keyword matching and select:', () => {
  const registry = new ToolRegistry([
    defineTool({
      name: 'calendar.create',
      description: 'Create a calendar event',
      searchHint: 'meeting appointment schedule',
      deferred: true,
      execute() {
        return { content: 'ok' }
      },
    }),
    defineTool({
      name: 'email.send',
      description: 'Send an email',
      searchHint: 'mail compose draft',
      deferred: true,
      execute() {
        return { content: 'ok' }
      },
    }),
  ])

  const keywordMatches = registry.searchDeferred('schedule')
  assert.equal(keywordMatches.length, 1)
  assert.equal(keywordMatches[0].name, 'calendar.create')

  const selected = registry.searchDeferred('select:email.send')
  assert.equal(selected.length, 1)
  assert.equal(selected[0].name, 'email.send')
})
