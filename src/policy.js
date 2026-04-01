export class PermissionPolicy {
  async evaluate() {
    return { decision: 'allow' }
  }
}

export class RiskAwarePolicy extends PermissionPolicy {
  constructor(options = {}) {
    super()
    this.autoApproveReadOnly = options.autoApproveReadOnly ?? true
    this.autoApproveDestructive = options.autoApproveDestructive ?? false
    this.alwaysDeny = new Set(options.alwaysDeny ?? [])
    this.alwaysAsk = new Set(options.alwaysAsk ?? [])
  }

  async evaluate({ tool, input, session }) {
    if (this.alwaysDeny.has(tool.name)) {
      return { decision: 'deny', reason: `Tool ${tool.name} is denied by policy.` }
    }
    if (this.alwaysAsk.has(tool.name)) {
      return { decision: 'ask', reason: `Tool ${tool.name} requires confirmation.` }
    }
    if (tool.checkPermission) {
      const toolDecision = await tool.checkPermission({ input, session })
      if (toolDecision?.decision && toolDecision.decision !== 'allow') {
        return toolDecision
      }
    }
    if (tool.destructive && !this.autoApproveDestructive) {
      return {
        decision: 'ask',
        reason: `Tool ${tool.name} is destructive and needs explicit approval.`,
      }
    }
    if (tool.requiresUserInteraction) {
      return {
        decision: 'ask',
        reason: `Tool ${tool.name} interacts with the user directly.`,
      }
    }
    if (tool.readOnly && this.autoApproveReadOnly) {
      return { decision: 'allow', reason: `Read-only tools are auto-approved.` }
    }
    return { decision: 'allow' }
  }
}
