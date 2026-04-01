import { createMessage } from './messages.js'

function partitionToolCalls(toolCalls, registry) {
  /** @type {Array<{concurrent: boolean, calls: Array<{id: string, name: string, input: any}>}>} */
  const batches = []

  for (const call of toolCalls) {
    const tool = registry.get(call.name)
    const concurrent = Boolean(tool?.concurrencySafe)
    const previous = batches.at(-1)

    if (concurrent && previous?.concurrent) {
      previous.calls.push(call)
    } else {
      batches.push({ concurrent, calls: [call] })
    }
  }

  return batches
}

async function executeSingleToolCall(call, context) {
  const { registry, policy, session, abortSignal, resultStore } = context
  const tool = registry.get(call.name)

  if (!tool) {
    return {
      type: 'tool-error',
      message: createMessage('tool', `Unknown tool: ${call.name}`, {
        toolName: call.name,
        toolCallId: call.id,
        meta: { error: true },
      }),
    }
  }

  try {
    tool.validate?.(call.input)
  } catch (error) {
    return {
      type: 'tool-error',
      message: createMessage('tool', `Validation failed: ${error.message}`, {
        toolName: tool.name,
        toolCallId: call.id,
        meta: { error: true },
      }),
    }
  }

  const permission = await policy.evaluate({
    tool,
    input: call.input,
    session,
  })

  if (permission.decision === 'deny' || permission.decision === 'ask') {
    const prefix =
      permission.decision === 'deny'
        ? 'Permission denied'
        : 'Permission required'
    return {
      type: 'tool-denied',
      message: createMessage('tool', `${prefix} for ${tool.name}. ${permission.reason ?? ''}`.trim(), {
        toolName: tool.name,
        toolCallId: call.id,
        meta: { denied: true, decision: permission.decision },
      }),
    }
  }

  const result = await tool.execute({
    input: call.input,
    session,
    registry,
    abortSignal,
  })

  const persisted = await resultStore.persistIfLarge(result.content, {
    toolName: tool.name,
    toolCallId: call.id,
    maxResultChars: tool.maxResultChars,
  })

  return {
    type: 'tool-result',
    message: createMessage('tool', persisted.content, {
      toolName: tool.name,
      toolCallId: call.id,
      meta: {
        ...result.meta,
        data: result.data,
        persisted: persisted.persisted ?? false,
        compactable: tool.compactable !== false,
      },
    }),
  }
}

async function* executeConcurrentBatch(batch, context) {
  const pending = new Set()
  const wrapped = batch.calls.map(call => {
    const promise = executeSingleToolCall(call, context)
      .then(result => ({ call, result }))
      .finally(() => pending.delete(promise))
    pending.add(promise)
    return promise
  })

  while (pending.size > 0) {
    const { call, result } = await Promise.race(pending)
    yield {
      type: 'tool-finished',
      call,
      ...result,
    }

    const tool = context.registry.get(call.name)
    if (
      result.type === 'tool-error' &&
      tool?.cancelSiblingsOnError &&
      !context.abortSignal?.aborted
    ) {
      if (typeof context.abortController?.abort === 'function') {
        context.abortController.abort(
          new Error(`Cancelled sibling tools after ${tool.name} failed.`),
        )
      }
    }
  }

  // prevent linter-like confusion around wrapped being unused
  void wrapped
}

async function* executeSerialBatch(batch, context) {
  for (const call of batch.calls) {
    yield {
      type: 'tool-start',
      call,
    }

    const result = await executeSingleToolCall(call, context)
    yield {
      type: 'tool-finished',
      call,
      ...result,
    }

    if (context.abortSignal?.aborted) {
      return
    }
  }
}

export class ToolExecutor {
  constructor(options = {}) {
    this.maxConcurrency = options.maxConcurrency ?? 10
  }

  async *execute(toolCalls, context) {
    const batches = partitionToolCalls(toolCalls, context.registry)

    for (const batch of batches) {
      if (batch.concurrent) {
        for (const call of batch.calls) {
          yield { type: 'tool-start', call }
        }
        yield* executeConcurrentBatch(batch, context)
      } else {
        yield* executeSerialBatch(batch, context)
      }

      if (context.abortSignal?.aborted) {
        return
      }
    }
  }
}
