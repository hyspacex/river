import { createMessage } from './messages.js'

export class ToolTimeoutError extends Error {
  constructor(message, { toolName, timeoutMs } = {}) {
    super(message)
    this.name = 'ToolTimeoutError'
    this.toolName = toolName
    this.timeoutMs = timeoutMs
  }
}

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

function combineAbortSignals(...signals) {
  const filtered = signals.filter(Boolean)
  if (filtered.length === 0) return undefined
  if (filtered.length === 1) return filtered[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(filtered)

  const controller = new AbortController()
  const forward = reason => {
    if (!controller.signal.aborted) controller.abort(reason)
  }
  for (const signal of filtered) {
    if (signal.aborted) {
      forward(signal.reason)
      break
    }
    signal.addEventListener('abort', () => forward(signal.reason), { once: true })
  }
  return controller.signal
}

async function runToolExecute(tool, call, { session, registry, abortSignal }) {
  const timeoutMs = Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0 ? tool.timeoutMs : null

  if (!timeoutMs) {
    return await tool.execute({
      input: call.input,
      session,
      registry,
      abortSignal,
    })
  }

  const timeoutController = new AbortController()
  const combined = combineAbortSignals(abortSignal, timeoutController.signal)

  let timeoutHandle
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      const error = new ToolTimeoutError(
        `Tool ${tool.name} exceeded ${timeoutMs}ms timeout.`,
        { toolName: tool.name, timeoutMs },
      )
      timeoutController.abort(error)
      reject(error)
    }, timeoutMs)
  })

  const executePromise = Promise.resolve().then(() =>
    tool.execute({ input: call.input, session, registry, abortSignal: combined }),
  )
  // Swallow a late rejection from the execute promise if the timeout wins the race.
  // Without this the tool's eventual rejection (e.g. via abort) would become
  // an unhandled rejection.
  executePromise.catch(() => {})

  try {
    return await Promise.race([executePromise, timeoutPromise])
  } finally {
    clearTimeout(timeoutHandle)
  }
}

async function resolveAskDecision(tool, call, initialPermission, { session, permissionResolver }) {
  if (typeof permissionResolver !== 'function') {
    return {
      decision: 'deny',
      reason:
        initialPermission.reason ??
        'No permissionResolver configured; ask decisions default to deny.',
    }
  }

  let resolved
  try {
    resolved = await permissionResolver({
      tool,
      call,
      input: call.input,
      session,
      reason: initialPermission.reason,
    })
  } catch (error) {
    return {
      decision: 'deny',
      reason: `Permission resolver threw: ${error?.message ?? error}`,
    }
  }

  if (!resolved || (resolved.decision !== 'allow' && resolved.decision !== 'deny')) {
    return {
      decision: 'deny',
      reason: 'Permission resolver returned an invalid decision.',
    }
  }
  return {
    decision: resolved.decision,
    reason: resolved.reason ?? initialPermission.reason,
  }
}

async function* executeSingleToolCall(call, context) {
  const { registry, policy, session, abortSignal, resultStore, permissionResolver } = context
  const tool = registry.get(call.name)

  if (!tool) {
    yield {
      type: 'tool-error',
      message: createMessage('tool', `Unknown tool: ${call.name}`, {
        toolName: call.name,
        toolCallId: call.id,
        meta: { error: true },
      }),
    }
    return
  }

  try {
    tool.validate?.(call.input)
  } catch (error) {
    yield {
      type: 'tool-error',
      message: createMessage('tool', `Validation failed: ${error.message}`, {
        toolName: tool.name,
        toolCallId: call.id,
        meta: { error: true },
      }),
    }
    return
  }

  const initialPermission = await policy.evaluate({
    tool,
    input: call.input,
    session,
  })

  let effectiveDecision = initialPermission

  if (initialPermission.decision === 'ask') {
    yield {
      type: 'permission-request',
      tool: { name: tool.name },
      reason: initialPermission.reason,
    }

    effectiveDecision = await resolveAskDecision(tool, call, initialPermission, {
      session,
      permissionResolver,
    })

    yield {
      type: 'permission-resolved',
      tool: { name: tool.name },
      decision: effectiveDecision.decision,
      reason: effectiveDecision.reason,
    }
  }

  if (effectiveDecision.decision === 'deny') {
    const prefix =
      initialPermission.decision === 'ask' ? 'Permission not granted' : 'Permission denied'
    yield {
      type: 'tool-denied',
      message: createMessage(
        'tool',
        `${prefix} for ${tool.name}. ${effectiveDecision.reason ?? ''}`.trim(),
        {
          toolName: tool.name,
          toolCallId: call.id,
          meta: {
            denied: true,
            decision: 'deny',
            originalDecision: initialPermission.decision,
          },
        },
      ),
    }
    return
  }

  let result
  try {
    result = await runToolExecute(tool, call, { session, registry, abortSignal })
  } catch (error) {
    if (error instanceof ToolTimeoutError) {
      yield {
        type: 'tool-error',
        message: createMessage('tool', `Tool ${tool.name} timed out after ${error.timeoutMs}ms.`, {
          toolName: tool.name,
          toolCallId: call.id,
          meta: { error: true, timeout: true, timeoutMs: error.timeoutMs },
        }),
      }
      return
    }
    throw error
  }

  const persisted = await resultStore.persistIfLarge(result.content, {
    toolName: tool.name,
    toolCallId: call.id,
    maxResultChars: tool.maxResultChars,
  })

  yield {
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

async function* mergeAsyncIterators(iterators) {
  const entries = iterators.map((iter, idx) => ({
    idx,
    iter,
    pending: iter.next().then(result => ({ idx, result })),
  }))
  const active = new Map(entries.map(entry => [entry.idx, entry]))

  while (active.size > 0) {
    const { idx, result } = await Promise.race(
      [...active.values()].map(entry => entry.pending),
    )
    const entry = active.get(idx)

    if (result.done) {
      active.delete(idx)
      continue
    }

    yield result.value
    entry.pending = entry.iter.next().then(r => ({ idx, result: r }))
  }
}

async function* executeConcurrentBatch(batch, context) {
  const iterators = batch.calls.map(call => {
    const inner = executeSingleToolCall(call, context)
    return (async function* attach() {
      for await (const event of inner) {
        yield { call, ...event }
      }
    })()
  })

  for await (const event of mergeAsyncIterators(iterators)) {
    yield event

    if (event.type === 'tool-error') {
      const tool = context.registry.get(event.call.name)
      if (
        tool?.cancelSiblingsOnError &&
        !context.abortSignal?.aborted &&
        typeof context.abortController?.abort === 'function'
      ) {
        context.abortController.abort(
          new Error(`Cancelled sibling tools after ${tool.name} failed.`),
        )
      }
    }
  }
}

async function* executeSerialBatch(batch, context) {
  for (const call of batch.calls) {
    yield { type: 'tool-start', call }

    for await (const event of executeSingleToolCall(call, context)) {
      yield { call, ...event }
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
