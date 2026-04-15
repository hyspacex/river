import { stableStringify } from './utils.js'

/**
 * @typedef {Object} ToolResult
 * @property {string} content
 * @property {Record<string, any>=} data
 * @property {Record<string, any>=} meta
 */

/**
 * @typedef {Object} ToolDecision
 * @property {'allow'|'ask'|'deny'} decision
 * @property {string=} reason
 */

/**
 * @typedef {Object} ToolExecutionContext
 * @property {any} input
 * @property {import('./agent.js').AgentSession} session
 * @property {AbortSignal=} abortSignal
 * @property {(event: any) => void=} emit
 * @property {import('./registry.js').ToolRegistry} registry
 */

/**
 * @typedef {Object} ToolDefinition
 * @property {string} name
 * @property {string} description
 * @property {Record<string, any>=} inputSchema
 * @property {string=} searchHint
 * @property {boolean=} deferred
 * @property {boolean=} alwaysLoad
 * @property {boolean=} readOnly
 * @property {boolean=} destructive
 * @property {boolean=} requiresUserInteraction
 * @property {boolean=} concurrencySafe
 * @property {'cancel'|'block'=} interruptBehavior
 * @property {number=} maxResultChars
 * @property {boolean=} compactable
 * @property {boolean=} cancelSiblingsOnError
 * @property {number=} timeoutMs
 * @property {(input: any) => void=} validate
 * @property {(args: { input: any, session: import('./agent.js').AgentSession }) => Promise<ToolDecision>|ToolDecision=} checkPermission
 * @property {(context: ToolExecutionContext) => Promise<ToolResult>|ToolResult} execute
 */

/**
 * Apply safe defaults to a tool.
 *
 * @param {ToolDefinition} definition
 * @returns {ToolDefinition}
 */
export function defineTool(definition) {
  return {
    inputSchema: { type: 'object', properties: {} },
    deferred: false,
    alwaysLoad: false,
    readOnly: false,
    destructive: false,
    requiresUserInteraction: false,
    concurrencySafe: false,
    interruptBehavior: 'cancel',
    maxResultChars: 20_000,
    compactable: true,
    cancelSiblingsOnError: false,
    ...definition,
  }
}

export function toToolSpec(tool) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
  }
}

export function formatToolReference(tool) {
  return `<function>${stableStringify(toToolSpec(tool))}</function>`
}
