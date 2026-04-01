export class ModelError extends Error {
  constructor(kind, message) {
    super(message)
    this.name = 'ModelError'
    this.kind = kind
  }
}

export class ContextOverflowError extends ModelError {
  constructor(message = 'Context window exceeded.') {
    super('context_overflow', message)
    this.name = 'ContextOverflowError'
  }
}

export class RateLimitError extends ModelError {
  constructor(message = 'Rate limited.') {
    super('rate_limit', message)
    this.name = 'RateLimitError'
  }
}

/**
 * Useful for tests and demos. You supply a queue of fixed responses or functions.
 */
export class ScriptedModel {
  constructor(steps = []) {
    this.steps = [...steps]
  }

  async complete(request) {
    if (this.steps.length === 0) {
      return {
        text: 'No scripted response configured.',
        stopReason: 'end_turn',
      }
    }

    const next = this.steps.shift()
    if (next instanceof Error) throw next
    if (typeof next === 'function') {
      return await next(request)
    }
    return next
  }
}
