import { ContextOverflowError } from './model.js'

export class RecoveryManager {
  constructor(options = {}) {
    this.maxContextOverflowRetries = options.maxContextOverflowRetries ?? 1
    this.maxOutputRetries = options.maxOutputRetries ?? 2
    this.escalatedMaxOutputTokens = options.escalatedMaxOutputTokens ?? 64_000
    this.defaultMaxOutputTokens = options.defaultMaxOutputTokens ?? 8_000
  }

  getMaxOutputTokens(session) {
    return session.runtime.maxOutputTokens ?? this.defaultMaxOutputTokens
  }

  async handleModelError(error, context) {
    const { session, contextManager } = context

    if (error instanceof ContextOverflowError) {
      session.runtime.contextOverflowRetries += 1
      if (session.runtime.contextOverflowRetries > this.maxContextOverflowRetries) {
        return { continue: false, event: { type: 'recovery-exhausted', reason: 'context_overflow' } }
      }

      const note = contextManager.injectSystemNote(
        session,
        'Context overflow hit. Compress prior context aggressively and continue without apologizing.',
      )

      return {
        continue: true,
        event: {
          type: 'recovery',
          reason: 'context_overflow',
          message: note,
        },
      }
    }

    return {
      continue: false,
      event: {
        type: 'model-error',
        error,
      },
    }
  }

  handleModelResponse(response, context) {
    const { session, contextManager } = context

    if (response.stopReason === 'max_output_tokens') {
      session.runtime.maxOutputRetries += 1

      if (
        session.runtime.maxOutputRetries === 1 &&
        !session.runtime.didEscalateMaxOutput
      ) {
        session.runtime.maxOutputTokens = this.escalatedMaxOutputTokens
        session.runtime.didEscalateMaxOutput = true
        return {
          continue: true,
          event: {
            type: 'recovery',
            reason: 'max_output_tokens_escalated',
          },
        }
      }

      if (session.runtime.maxOutputRetries <= this.maxOutputRetries) {
        const note = contextManager.injectSystemNote(
          session,
          'Output token limit hit. Resume directly. No apology, no recap. Continue from the last unfinished thought.',
        )
        return {
          continue: true,
          event: {
            type: 'recovery',
            reason: 'max_output_tokens_continue',
            message: note,
          },
        }
      }

      return {
        continue: false,
        event: {
          type: 'recovery-exhausted',
          reason: 'max_output_tokens',
        },
      }
    }

    session.runtime.maxOutputRetries = 0
    session.runtime.contextOverflowRetries = 0
    session.runtime.maxOutputTokens = undefined
    return { continue: false, event: null }
  }
}
