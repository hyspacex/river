import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createMessage } from './messages.js'
import { ToolRegistry, createToolSearchTool } from './registry.js'
import { PromptBuilder } from './prompt.js'
import { RiskAwarePolicy } from './policy.js'
import { ToolExecutor } from './executor.js'
import { ContextManager } from './context.js'
import { ToolResultStore } from './storage.js'
import { RecoveryManager } from './recovery.js'
import { createId } from './utils.js'

/**
 * @typedef {Object} AgentSession
 * @property {string} id
 * @property {import('./messages.js').AgentMessage[]} messages
 * @property {Set<string>} discoveredTools
 * @property {{inputTokens: number, outputTokens: number}} usage
 * @property {Map<string, string>} replacements
 * @property {Record<string, any>} runtime
 */

export class AgentEngine {
  constructor(options) {
    this.model = options.model
    this.registry = options.registry instanceof ToolRegistry
      ? options.registry
      : new ToolRegistry(options.registry ?? [])

    if (!this.registry.has('tool.search')) {
      this.registry.add(createToolSearchTool(this.registry))
    }

    this.promptBuilder = options.promptBuilder ?? new PromptBuilder()
    this.policy = options.policy ?? new RiskAwarePolicy()
    this.contextManager = options.contextManager ?? new ContextManager()
    this.executor = options.executor ?? new ToolExecutor()
    this.recovery = options.recovery ?? new RecoveryManager()
    this.permissionResolver = options.permissionResolver
    this.baseDir = options.baseDir ?? join(process.cwd(), '.tiny-agent')
  }

  async createSession(options = {}) {
    const id = options.id ?? createId('session')
    const sessionDir = join(this.baseDir, id)
    await mkdir(sessionDir, { recursive: true })

    return {
      id,
      messages: [],
      discoveredTools: new Set(options.discoveredTools ?? []),
      usage: {
        inputTokens: 0,
        outputTokens: 0,
      },
      replacements: new Map(),
      runtime: {
        contextOverflowRetries: 0,
        maxOutputRetries: 0,
        maxOutputTokens: undefined,
        didEscalateMaxOutput: false,
      },
      sessionDir,
    }
  }

  async *run(input, options = {}) {
    const session = options.session ?? (await this.createSession())
    const abortController = options.abortController ?? new AbortController()
    const resultStore = new ToolResultStore(session.sessionDir)
    const permissionResolver = options.permissionResolver ?? this.permissionResolver

    const userMessage = createMessage('user', input)
    session.messages.push(userMessage)
    yield { type: 'message', message: userMessage, session }

    const maxTurns = options.maxTurns ?? 10

    for (let turn = 0; turn < maxTurns; turn += 1) {
      const prompt = this.promptBuilder.build({
        session,
        registry: this.registry,
      })

      const prepared = this.contextManager.prepare(session)
      for (const event of prepared.events) {
        yield { ...event, session }
      }

      const loadedTools = this.registry.listLoaded(session.discoveredTools)
      const systemMessage = createMessage('system', prompt.text, {
        synthetic: true,
        meta: {
          prompt: true,
          staticPrompt: prompt.staticPrompt,
          dynamicPrompt: prompt.dynamicPrompt,
        },
      })

      let response
      try {
        response = await this.model.complete({
          messages: [systemMessage, ...prepared.messages],
          systemPrompt: {
            staticPrompt: prompt.staticPrompt,
            dynamicPrompt: prompt.dynamicPrompt,
          },
          tools: loadedTools,
          allTools: this.registry.list(),
          maxOutputTokens: this.recovery.getMaxOutputTokens(session),
          abortSignal: abortController.signal,
        })
      } catch (error) {
        const recovery = await this.recovery.handleModelError(error, {
          session,
          contextManager: this.contextManager,
        })

        yield { ...recovery.event, session }

        if (recovery.continue) {
          continue
        }

        throw error
      }

      if (response.usage) {
        session.usage.inputTokens += response.usage.inputTokens ?? 0
        session.usage.outputTokens += response.usage.outputTokens ?? 0
      }

      const assistantMessage = createMessage('assistant', response.text ?? '', {
        toolCalls: response.toolCalls ?? [],
        meta: {
          stopReason: response.stopReason ?? 'end_turn',
          ...(response.modelPayload ? { modelPayload: response.modelPayload } : {}),
        },
      })
      session.messages.push(assistantMessage)
      yield { type: 'message', message: assistantMessage, session }

      const responseRecovery = this.recovery.handleModelResponse(response, {
        session,
        contextManager: this.contextManager,
      })

      if (responseRecovery.event) {
        yield { ...responseRecovery.event, session }
      }
      if (responseRecovery.continue) {
        continue
      }

      if (response.toolCalls?.length) {
        for await (const event of this.executor.execute(response.toolCalls, {
          session,
          registry: this.registry,
          policy: this.policy,
          permissionResolver,
          abortSignal: abortController.signal,
          abortController,
          resultStore,
        })) {
          if (event.message) {
            session.messages.push(event.message)
          }
          yield { ...event, session }
        }

        if (abortController.signal.aborted) {
          yield { type: 'aborted', reason: abortController.signal.reason, session }
          return { session }
        }

        continue
      }

      return { session }
    }

    yield { type: 'stopped', reason: 'max_turns', session }
    return { session }
  }
}
