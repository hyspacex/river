import { defineTool, formatToolReference, toToolSpec } from './tool.js'
import { keywordScore } from './utils.js'

export class ToolRegistry {
  /**
   * @param {import('./tool.js').ToolDefinition[]=} tools
   */
  constructor(tools = []) {
    /** @type {Map<string, import('./tool.js').ToolDefinition>} */
    this.tools = new Map()
    for (const tool of tools) {
      this.add(tool)
    }
  }

  /**
   * @param {import('./tool.js').ToolDefinition} tool
   */
  add(tool) {
    const normalized = defineTool(tool)
    this.tools.set(normalized.name, normalized)
    return this
  }

  has(name) {
    return this.tools.has(name)
  }

  get(name) {
    return this.tools.get(name)
  }

  list() {
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  listDeferred() {
    return this.list().filter(tool => tool.deferred && !tool.alwaysLoad)
  }

  listLoaded(discoveredTools = new Set()) {
    return this.list().filter(
      tool => !tool.deferred || tool.alwaysLoad || discoveredTools.has(tool.name),
    )
  }

  /**
   * Search deferred tools. Supports:
   * - select:ToolA,ToolB
   * - free text keywords
   *
   * @param {string} query
   * @param {{maxResults?: number}=} options
   */
  searchDeferred(query, options = {}) {
    const maxResults = options.maxResults ?? 8
    const deferred = this.listDeferred()

    if (query.startsWith('select:')) {
      const selectedNames = query
        .slice('select:'.length)
        .split(',')
        .map(part => part.trim())
        .filter(Boolean)

      return deferred.filter(tool => selectedNames.includes(tool.name)).slice(0, maxResults)
    }

    const scored = deferred
      .map(tool => {
        const haystack = [
          tool.name,
          tool.description,
          tool.searchHint ?? '',
        ].join(' ')
        return { tool, score: keywordScore(haystack, query) }
      })
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))

    return scored.slice(0, maxResults).map(item => item.tool)
  }

  formatDeferredList() {
    return this.listDeferred()
      .map(tool => tool.name)
      .join('\n')
  }

  buildToolReferences(toolNames) {
    return toolNames
      .map(name => this.get(name))
      .filter(Boolean)
      .map(tool => formatToolReference(tool))
  }
}

/**
 * Small built-in discovery tool for deferred schemas.
 *
 * @param {ToolRegistry} registry
 */
export function createToolSearchTool(registry) {
  return defineTool({
    name: 'tool.search',
    description:
      'Fetch the full schema definitions for deferred tools by name or keywords before using them.',
    alwaysLoad: true,
    readOnly: true,
    concurrencySafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Either select:ToolA,ToolB for exact fetches or keywords like "email draft".',
        },
        maxResults: { type: 'number', minimum: 1, maximum: 20 },
      },
      required: ['query'],
    },
    execute: ({ input, session }) => {
      const tools = registry.searchDeferred(input.query, {
        maxResults: input.maxResults ?? 8,
      })

      for (const tool of tools) {
        session.discoveredTools.add(tool.name)
      }

      const references = tools.map(tool => toToolSpec(tool))
      return {
        content: JSON.stringify({ tools: references }, null, 2),
        data: { tools: references },
        meta: { discovered: tools.map(tool => tool.name) },
      }
    },
  })
}
