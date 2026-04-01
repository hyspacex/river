import { createMessage, normalizeMessagesForModel } from './messages.js'
import { CLEARED_TOOL_RESULT_MESSAGE } from './storage.js'
import { estimateTokens } from './utils.js'

export class HeuristicSummarizer {
  summarize(messages, options = {}) {
    const maxItems = options.maxItems ?? 12
    const lines = []

    for (const message of messages.slice(0, maxItems)) {
      if (message.role === 'tool') {
        lines.push(`- Tool ${message.toolName ?? 'unknown'}: ${message.content.slice(0, 140)}`)
      } else {
        lines.push(`- ${message.role}: ${message.content.slice(0, 140)}`)
      }
    }

    return [
      `Summary of earlier context:`,
      ...lines,
      messages.length > maxItems
        ? `- ${messages.length - maxItems} additional earlier messages omitted from the heuristic summary.`
        : '',
    ]
      .filter(Boolean)
      .join('\n')
  }
}

export class ContextManager {
  constructor(options = {}) {
    this.maxContextTokens = options.maxContextTokens ?? 24_000
    this.toolResultBudgetChars = options.toolResultBudgetChars ?? 32_000
    this.keepRecentCompactable = options.keepRecentCompactable ?? 6
    this.summarizer = options.summarizer ?? new HeuristicSummarizer()
  }

  /**
   * Add a note-like synthetic user message that the model can use for recovery.
   *
   * @param {import('./agent.js').AgentSession} session
   * @param {string} content
   */
  injectSystemNote(session, content) {
    const message = createMessage('user', content, {
      synthetic: true,
      meta: { recovery: true },
    })
    session.messages.push(message)
    return message
  }

  applyStableToolResultBudget(session, messages) {
    let totalChars = messages
      .filter(message => message.role === 'tool')
      .reduce((sum, message) => sum + message.content.length, 0)

    if (totalChars <= this.toolResultBudgetChars) {
      return messages.map(message => ({ ...message }))
    }

    return messages.map(message => {
      if (message.role !== 'tool') return { ...message }
      if (totalChars <= this.toolResultBudgetChars) return { ...message }
      if (message.meta?.compactable === false) return { ...message }

      const cachedReplacement = session.replacements.get(message.id)
      const replacement =
        cachedReplacement ?? `[cleared:${message.toolName ?? 'tool'}]`
      session.replacements.set(message.id, replacement)

      totalChars -= message.content.length
      totalChars += replacement.length

      return {
        ...message,
        content: replacement,
        meta: { ...message.meta, replaced: true },
      }
    })
  }

  microCompact(messages) {
    const compactableToolMessages = messages.filter(
      message =>
        message.role === 'tool' &&
        message.meta?.compactable !== false &&
        !message.meta?.persisted,
    )

    const keepSet = new Set(
      compactableToolMessages
        .slice(-this.keepRecentCompactable)
        .map(message => message.id),
    )

    return messages.map(message => {
      if (
        message.role === 'tool' &&
        !keepSet.has(message.id) &&
        message.meta?.compactable !== false &&
        !message.meta?.persisted
      ) {
        return {
          ...message,
          content: CLEARED_TOOL_RESULT_MESSAGE,
          meta: { ...message.meta, microCompacted: true },
        }
      }
      return { ...message }
    })
  }

  summarizeIfNeeded(messages) {
    const tokenEstimate = estimateTokens(messages.map(message => `${message.role}: ${message.content}`))
    if (tokenEstimate <= this.maxContextTokens) {
      return {
        messages,
        compacted: false,
      }
    }

    const splitIndex = Math.max(1, Math.floor(messages.length / 2))
    const older = messages.slice(0, splitIndex)
    const newer = messages.slice(splitIndex)

    const summary = this.summarizer.summarize(older)
    return {
      compacted: true,
      messages: [
        createMessage('system', summary, {
          synthetic: true,
          meta: { summary: true },
        }),
        ...newer,
      ],
    }
  }

  /**
   * Normalize and compact the raw session transcript before model invocation.
   *
   * @param {import('./agent.js').AgentSession} session
   * @returns {{messages: import('./messages.js').AgentMessage[], events: any[]}}
   */
  prepare(session) {
    let messages = normalizeMessagesForModel(session.messages)
    const events = []

    messages = this.applyStableToolResultBudget(session, messages)
    messages = this.microCompact(messages)

    const summarized = this.summarizeIfNeeded(messages)
    if (summarized.compacted) {
      events.push({
        type: 'context-compacted',
        strategy: 'summary',
      })
    }

    return {
      messages: summarized.messages,
      events,
    }
  }
}
