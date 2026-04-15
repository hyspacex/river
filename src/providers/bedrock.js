import { createHash } from 'node:crypto'
import { ContextOverflowError, ModelError, RateLimitError } from '../model.js'

const MAX_BEDROCK_TOOL_NAME_LENGTH = 64
const DEFAULT_MAX_TOOL_RESULT_JSON_CHARS = 16_000

let sdkPromise

async function loadBedrockSdk() {
  if (!sdkPromise) {
    sdkPromise = import('@aws-sdk/client-bedrock-runtime')
      .then(mod => {
        const sdk = mod?.default && typeof mod.default === 'object'
          ? { ...mod.default, ...mod }
          : mod

        const BedrockRuntimeClient = sdk.BedrockRuntimeClient
        const ConverseCommand = sdk.ConverseCommand

        if (!BedrockRuntimeClient || !ConverseCommand) {
          throw new Error(
            'Could not load BedrockRuntimeClient and ConverseCommand from @aws-sdk/client-bedrock-runtime.',
          )
        }

        return { BedrockRuntimeClient, ConverseCommand }
      })
      .catch(error => {
        throw new Error(
          'Bedrock provider requires @aws-sdk/client-bedrock-runtime. Install it with: npm install @aws-sdk/client-bedrock-runtime',
          { cause: error },
        )
      })
  }

  return sdkPromise
}

function deepCloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value))
}

function shortHash(value) {
  return createHash('sha1').update(String(value)).digest('hex').slice(0, 8)
}

function sanitizeForBedrockToolName(name) {
  const normalized = String(name ?? '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'tool'
  return /^[a-zA-Z]/.test(normalized) ? normalized : `t_${normalized}`
}

function isValidBedrockToolName(name) {
  return /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name)
}

export function toBedrockToolAlias(name, options = {}) {
  const original = String(name ?? '')
  const preferred = sanitizeForBedrockToolName(original)

  if (!options.seed && preferred === original && isValidBedrockToolName(original)) {
    return original
  }

  const hash = shortHash(options.seed ? `${name}:${options.seed}` : name)
  const maxPrefixLength = MAX_BEDROCK_TOOL_NAME_LENGTH - hash.length - 1
  const clippedPrefix = preferred.slice(0, Math.max(1, maxPrefixLength))
  return `${clippedPrefix}_${hash}`
}

export function buildBedrockToolNameMap(tools = []) {
  const originalToBedrock = new Map()
  const bedrockToOriginal = new Map()

  for (const tool of tools) {
    let seed = 0
    let alias = toBedrockToolAlias(tool.name, { seed })

    while (bedrockToOriginal.has(alias) && bedrockToOriginal.get(alias) !== tool.name) {
      seed += 1
      alias = toBedrockToolAlias(tool.name, { seed })
    }

    originalToBedrock.set(tool.name, alias)
    bedrockToOriginal.set(alias, tool.name)
  }

  return { originalToBedrock, bedrockToOriginal }
}

function replaceToolNamesInText(text, toolNameMap) {
  if (typeof text !== 'string' || text.length === 0) return text ?? ''

  const pairs = [...toolNameMap.originalToBedrock.entries()]
    .sort((a, b) => b[0].length - a[0].length)

  let nextText = text
  for (const [originalName, alias] of pairs) {
    nextText = nextText.replaceAll(originalName, alias)
  }

  return nextText
}

function restoreToolNamesInText(text, toolNameMap) {
  if (typeof text !== 'string' || text.length === 0) return text ?? ''

  const pairs = [...toolNameMap.bedrockToOriginal.entries()]
    .sort((a, b) => b[0].length - a[0].length)

  let nextText = text
  for (const [alias, originalName] of pairs) {
    nextText = nextText.replaceAll(alias, originalName)
  }

  return nextText
}

function normalizeBedrockToolChoice(toolChoice, toolNameMap) {
  if (!toolChoice) return undefined

  if (toolChoice === 'auto') return { auto: {} }
  if (toolChoice === 'any') return { any: {} }

  if (toolChoice.type === 'tool' && toolChoice.name) {
    return {
      tool: {
        name: toolNameMap.originalToBedrock.get(toolChoice.name) ?? toolChoice.name,
      },
    }
  }

  if (toolChoice.tool?.name) {
    return {
      ...toolChoice,
      tool: {
        ...toolChoice.tool,
        name: toolNameMap.originalToBedrock.get(toolChoice.tool.name) ?? toolChoice.tool.name,
      },
    }
  }

  return deepCloneJson(toolChoice)
}

export function toBedrockToolConfig(tools = [], options = {}) {
  if (!tools.length) {
    return {
      toolConfig: undefined,
      toolNameMap: buildBedrockToolNameMap(options.allTools ?? tools),
    }
  }

  const toolNameMap = buildBedrockToolNameMap(options.allTools ?? tools)

  const bedrockTools = tools.map(tool => ({
    toolSpec: {
      name: toolNameMap.originalToBedrock.get(tool.name),
      description: tool.description,
      inputSchema: {
        json: deepCloneJson(tool.inputSchema ?? { type: 'object', properties: {} }),
      },
    },
  }))

  const toolChoice = normalizeBedrockToolChoice(options.toolChoice, toolNameMap)

  return {
    toolNameMap,
    toolConfig: {
      tools: bedrockTools,
      ...(toolChoice ? { toolChoice } : {}),
    },
  }
}

function isJsonSerializable(value) {
  if (value === undefined) return false

  try {
    JSON.stringify(value)
    return true
  } catch {
    return false
  }
}

function toJsonToolResultContent(value, options = {}) {
  const maxChars = options.maxToolResultJsonChars ?? DEFAULT_MAX_TOOL_RESULT_JSON_CHARS
  if (!isJsonSerializable(value)) return null

  const serialized = JSON.stringify(value)
  if (serialized.length > maxChars) return null

  return [{ json: JSON.parse(serialized) }]
}

function toBedrockToolResultContent(message, toolNameMap, options = {}) {
  const isError = message.meta?.error || message.meta?.denied
  if (isError) {
    return [{ text: message.content ?? '' }]
  }

  if (message.toolName === 'tool.search' && Array.isArray(message.meta?.data?.tools)) {
    const aliasedTools = message.meta.data.tools.map(tool => ({
      ...tool,
      name: toolNameMap.originalToBedrock.get(tool.name) ?? tool.name,
    }))

    return [{ json: { tools: aliasedTools } }]
  }

  if (!message.meta?.persisted && message.meta?.data !== undefined) {
    const jsonContent = toJsonToolResultContent(message.meta.data, options)
    if (jsonContent) return jsonContent
  }

  return [{ text: message.content ?? '' }]
}

function toBedrockToolResultBlock(message, toolNameMap, options = {}) {
  const result = {
    toolUseId: message.toolCallId,
    content: toBedrockToolResultContent(message, toolNameMap, options),
  }

  if (message.meta?.error || message.meta?.denied) {
    result.status = 'error'
  }

  return { toolResult: result }
}

function toBedrockAssistantMessage(message, toolNameMap) {
  const providerPayload = message.meta?.modelPayload
  if (providerPayload?.provider === 'bedrock' && providerPayload.message?.content?.length) {
    return deepCloneJson(providerPayload.message)
  }

  const content = []

  if (message.content?.length) {
    content.push({ text: message.content })
  }

  for (const call of message.toolCalls ?? []) {
    content.push({
      toolUse: {
        toolUseId: call.id,
        name: toolNameMap.originalToBedrock.get(call.name) ?? call.name,
        input: deepCloneJson(call.input ?? {}),
      },
    })
  }

  if (content.length === 0) return null

  return {
    role: 'assistant',
    content,
  }
}

function toBedrockUserMessage(message, toolNameMap) {
  if (!message.content?.length) return null

  const shouldRewriteToolNames = message.role === 'system' || message.meta?.prompt
  const text = shouldRewriteToolNames
    ? replaceToolNamesInText(message.content, toolNameMap)
    : message.content

  return {
    role: 'user',
    content: [{ text }],
  }
}

export function toBedrockConversation(messages = [], options = {}) {
  const toolNameMap = options.toolNameMap ?? buildBedrockToolNameMap(options.allTools ?? options.tools ?? [])
  const system = []
  const conversation = []
  const enablePromptCaching = Boolean(options.enablePromptCaching)

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]

    if (message.role === 'system') {
      if (
        enablePromptCaching &&
        typeof message.meta?.staticPrompt === 'string' &&
        typeof message.meta?.dynamicPrompt === 'string'
      ) {
        const staticText = replaceToolNamesInText(message.meta.staticPrompt, toolNameMap)
        const dynamicText = replaceToolNamesInText(message.meta.dynamicPrompt, toolNameMap)
        if (staticText) {
          system.push({ text: staticText })
          system.push({ cachePoint: { type: 'default' } })
        }
        if (dynamicText) system.push({ text: dynamicText })
        continue
      }

      const text = replaceToolNamesInText(message.content ?? '', toolNameMap)
      if (text) {
        system.push({ text })
      }
      continue
    }

    if (message.role === 'tool') {
      const content = []
      while (index < messages.length && messages[index].role === 'tool') {
        content.push(toBedrockToolResultBlock(messages[index], toolNameMap, options))
        index += 1
      }
      index -= 1

      if (content.length) {
        conversation.push({ role: 'user', content })
      }
      continue
    }

    if (message.role === 'assistant') {
      const serialized = toBedrockAssistantMessage(message, toolNameMap)
      if (serialized) conversation.push(serialized)
      continue
    }

    if (message.role === 'user') {
      const serialized = toBedrockUserMessage(message, toolNameMap)
      if (serialized) conversation.push(serialized)
    }
  }

  return { system, messages: conversation, toolNameMap }
}

function mapBedrockStopReason(stopReason) {
  if (stopReason === 'max_tokens') return 'max_output_tokens'
  return stopReason ?? 'end_turn'
}

function normalizeToolSearchInput(call, toolNameMap) {
  if (call.name !== 'tool.search') return call
  if (typeof call.input?.query !== 'string') return call

  return {
    ...call,
    input: {
      ...call.input,
      query: restoreToolNamesInText(call.input.query, toolNameMap),
    },
  }
}

export function parseBedrockConverseResponse(response, options = {}) {
  const toolNameMap = options.toolNameMap ?? buildBedrockToolNameMap([])
  const stopReason = response?.stopReason ?? 'end_turn'

  if (stopReason === 'model_context_window_exceeded') {
    throw new ContextOverflowError('Bedrock reported that the model context window was exceeded.')
  }

  const blocks = response?.output?.message?.content ?? []
  const textParts = []
  const toolCalls = []

  for (const block of blocks) {
    if (typeof block?.text === 'string') {
      textParts.push(block.text)
      continue
    }

    if (block?.toolUse) {
      const originalName = toolNameMap.bedrockToOriginal.get(block.toolUse.name) ?? block.toolUse.name
      const normalizedCall = normalizeToolSearchInput({
        id: block.toolUse.toolUseId,
        name: originalName,
        input: deepCloneJson(block.toolUse.input ?? {}),
      }, toolNameMap)

      toolCalls.push(normalizedCall)
    }
  }

  return {
    text: textParts.join('\n').trim(),
    toolCalls,
    stopReason: mapBedrockStopReason(stopReason),
    usage: response?.usage
      ? {
          inputTokens: response.usage.inputTokens ?? 0,
          outputTokens: response.usage.outputTokens ?? 0,
        }
      : undefined,
    modelPayload: {
      provider: 'bedrock',
      message: deepCloneJson(response?.output?.message ?? null),
      stopReason,
      additionalModelResponseFields: deepCloneJson(
        response?.additionalModelResponseFields ?? null,
      ),
    },
    raw: deepCloneJson(response ?? null),
  }
}

function looksLikeContextOverflow(message) {
  return /context|window|maximum context|too many tokens|input is too long|prompt is too long|model_context_window_exceeded/i.test(
    message ?? '',
  )
}

export function normalizeBedrockError(error) {
  if (error instanceof ModelError) return error

  const message = error?.message ?? 'Bedrock request failed.'
  const name = error?.name ?? error?.Code ?? 'BedrockError'
  const statusCode = error?.$metadata?.httpStatusCode

  if (name === 'ValidationException' && looksLikeContextOverflow(message)) {
    return new ContextOverflowError(message)
  }

  if (
    name === 'ThrottlingException' ||
    name === 'ModelNotReadyException' ||
    statusCode === 429
  ) {
    return new RateLimitError(message)
  }

  if (name === 'AccessDeniedException') {
    return new ModelError('permission', message)
  }

  if (name === 'ModelTimeoutException') {
    return new ModelError('timeout', message)
  }

  if (name === 'ServiceUnavailableException' || name === 'InternalServerException') {
    return new ModelError('temporary', message)
  }

  if (looksLikeContextOverflow(message)) {
    return new ContextOverflowError(message)
  }

  return new ModelError('provider_error', `${name}: ${message}`)
}

export class BedrockConverseModel {
  constructor(options = {}) {
    this.modelId = options.modelId ?? process.env.BEDROCK_MODEL_ID
    this.region = options.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION
    this.client = options.client
    this.clientConfig = options.clientConfig ?? {}
    this.sendConverse = options.sendConverse
    this.temperature = options.temperature
    this.topP = options.topP
    this.stopSequences = options.stopSequences
    this.toolChoice = options.toolChoice
    this.requestMetadata = options.requestMetadata
    this.performanceConfig = options.performanceConfig
    this.serviceTier = options.serviceTier
    this.additionalModelRequestFields = options.additionalModelRequestFields
    this.additionalModelResponseFieldPaths = options.additionalModelResponseFieldPaths
    this.outputConfig = options.outputConfig
    this.maxToolResultJsonChars =
      options.maxToolResultJsonChars ?? DEFAULT_MAX_TOOL_RESULT_JSON_CHARS
    this.enablePromptCaching = Boolean(options.enablePromptCaching)
  }

  async getClient() {
    if (this.client) return this.client

    const { BedrockRuntimeClient } = await loadBedrockSdk()
    this.client = new BedrockRuntimeClient({
      ...this.clientConfig,
      ...(this.region ? { region: this.region } : {}),
    })
    return this.client
  }

  buildInferenceConfig(request) {
    const inferenceConfig = {
      ...(request.maxOutputTokens ? { maxTokens: request.maxOutputTokens } : {}),
      ...(this.temperature != null ? { temperature: this.temperature } : {}),
      ...(this.topP != null ? { topP: this.topP } : {}),
      ...(this.stopSequences?.length ? { stopSequences: [...this.stopSequences] } : {}),
    }

    return Object.keys(inferenceConfig).length ? inferenceConfig : undefined
  }

  toRequest(request) {
    const tools = request.tools ?? []
    const allTools = request.allTools ?? tools
    const { toolConfig, toolNameMap } = toBedrockToolConfig(tools, {
      allTools,
      toolChoice: this.toolChoice,
    })

    const conversation = toBedrockConversation(request.messages ?? [], {
      tools,
      allTools,
      toolNameMap,
      maxToolResultJsonChars: this.maxToolResultJsonChars,
      enablePromptCaching: this.enablePromptCaching,
    })

    const params = {
      modelId: this.modelId,
      messages: conversation.messages,
      ...(conversation.system.length ? { system: conversation.system } : {}),
      ...(toolConfig ? { toolConfig } : {}),
      ...(this.buildInferenceConfig(request) ? { inferenceConfig: this.buildInferenceConfig(request) } : {}),
      ...(this.additionalModelRequestFields
        ? { additionalModelRequestFields: deepCloneJson(this.additionalModelRequestFields) }
        : {}),
      ...(this.additionalModelResponseFieldPaths?.length
        ? { additionalModelResponseFieldPaths: [...this.additionalModelResponseFieldPaths] }
        : {}),
      ...(this.requestMetadata ? { requestMetadata: deepCloneJson(this.requestMetadata) } : {}),
      ...(this.performanceConfig ? { performanceConfig: deepCloneJson(this.performanceConfig) } : {}),
      ...(this.serviceTier ? { serviceTier: deepCloneJson(this.serviceTier) } : {}),
      ...(this.outputConfig ? { outputConfig: deepCloneJson(this.outputConfig) } : {}),
    }

    return {
      params,
      toolNameMap,
    }
  }

  async invoke(params, abortSignal) {
    if (typeof this.sendConverse === 'function') {
      return await this.sendConverse(params, { abortSignal })
    }

    const client = await this.getClient()
    const { ConverseCommand } = await loadBedrockSdk()
    return await client.send(new ConverseCommand(params), { abortSignal })
  }

  async complete(request) {
    if (!this.modelId) {
      throw new ModelError(
        'configuration',
        'BedrockConverseModel requires a modelId. Pass it in the constructor or set BEDROCK_MODEL_ID.',
      )
    }

    const { params, toolNameMap } = this.toRequest(request)

    try {
      const response = await this.invoke(params, request.abortSignal)
      return parseBedrockConverseResponse(response, { toolNameMap })
    } catch (error) {
      throw normalizeBedrockError(error)
    }
  }
}
