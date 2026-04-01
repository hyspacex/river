import { createId } from './utils.js'

/**
 * @typedef {'system'|'user'|'assistant'|'tool'} Role
 */

/**
 * @typedef {Object} AgentMessage
 * @property {string} id
 * @property {Role} role
 * @property {string} content
 * @property {string=} toolName
 * @property {string=} toolCallId
 * @property {Array<{id: string, name: string, input: any}>=} toolCalls
 * @property {boolean=} synthetic
 * @property {Record<string, any>=} meta
 */

/**
 * @param {Role} role
 * @param {string} content
 * @param {Partial<AgentMessage>=} extras
 * @returns {AgentMessage}
 */
export function createMessage(role, content, extras = {}) {
  return {
    id: extras.id ?? createId(role),
    role,
    content,
    ...extras,
  }
}

export function mergeAdjacentUserMessages(messages) {
  /** @type {AgentMessage[]} */
  const merged = []
  for (const message of messages) {
    const prev = merged.at(-1)
    const canMerge =
      prev &&
      prev.role === 'user' &&
      message.role === 'user' &&
      !prev.toolCallId &&
      !message.toolCallId &&
      !prev.toolCalls?.length &&
      !message.toolCalls?.length

    if (canMerge) {
      prev.content = [prev.content, message.content].filter(Boolean).join('\n\n')
      continue
    }
    merged.push({ ...message })
  }
  return merged
}

export function stripUiOnlyAndEmptyMessages(messages) {
  return messages.filter(message => {
    if (message.meta?.uiOnly) return false
    if (message.role === 'assistant') {
      const hasText = Boolean(message.content?.trim())
      const hasTools = Boolean(message.toolCalls?.length)
      const hasModelPayload = Boolean(message.meta?.modelPayload)
      return hasText || hasTools || hasModelPayload
    }
    if (message.role === 'tool') {
      return Boolean(message.toolCallId)
    }
    return true
  })
}

/**
 * Normalize the transcript before sending it to the model.
 * This is intentionally separate from the raw session transcript.
 *
 * @param {AgentMessage[]} messages
 * @returns {AgentMessage[]}
 */
export function normalizeMessagesForModel(messages) {
  return mergeAdjacentUserMessages(stripUiOnlyAndEmptyMessages(messages)).map(message => ({
    ...message,
    content: typeof message.content === 'string' ? message.content.trimEnd() : '',
  }))
}
