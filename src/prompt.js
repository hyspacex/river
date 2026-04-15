export const DYNAMIC_BOUNDARY = '<!-- DYNAMIC-CONTEXT-BOUNDARY -->'

/**
 * Builds a two-section system prompt. The static section is intended to be
 * stable across turns and sessions (identity, guidance) and is therefore the
 * natural prompt-cache breakpoint. The dynamic section carries per-session
 * context that shifts every turn (session id, deferred tool list, etc).
 * Providers that support prompt caching (e.g. Bedrock with `enablePromptCaching`)
 * insert a cache breakpoint between the two.
 */
export class PromptBuilder {
  constructor(options = {}) {
    this.identity = options.identity ?? 'You are a capable, generic, tool-using agent.'
    this.staticSections = options.staticSections ?? [
      this.identity,
      `Use tools when they reduce uncertainty or let you act safely.`,
      `Prefer the smallest reliable action. Avoid premature abstraction.`,
      `Give short progress updates during long tasks.`,
      `Do not blindly repeat failed actions. Diagnose, adjust, then retry.`,
      `Treat permission denials as signals about user intent, not obstacles to bypass.`,
    ]
    this.dynamicSectionBuilder =
      options.dynamicSectionBuilder ??
      (({ session, registry }) => {
        const deferredList = registry.formatDeferredList()
        return [
          `Session id: ${session.id}`,
          deferredList
            ? `Deferred tools available by name only until fetched with tool.search:\n${deferredList}`
            : `There are no deferred tools in this session.`,
        ]
      })
  }

  build({ session, registry }) {
    const staticPrompt = this.staticSections.join('\n\n')
    const dynamicPrompt = this.dynamicSectionBuilder({ session, registry }).join('\n\n')

    return {
      staticPrompt,
      dynamicPrompt,
      text: [staticPrompt, DYNAMIC_BOUNDARY, dynamicPrompt].join('\n\n'),
    }
  }
}
