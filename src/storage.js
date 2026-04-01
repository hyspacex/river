import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createId, truncate } from './utils.js'

export const PERSISTED_OUTPUT_TAG = '<persisted-output>'
export const PERSISTED_OUTPUT_CLOSED_TAG = '</persisted-output>'
export const CLEARED_TOOL_RESULT_MESSAGE = '[Old tool result content cleared]'

export class ToolResultStore {
  constructor(baseDir) {
    this.baseDir = baseDir
    this.toolResultsDir = join(baseDir, 'tool-results')
  }

  async ensureReady() {
    await mkdir(this.toolResultsDir, { recursive: true })
  }

  /**
   * Persist large results to disk and replace transcript content with a stable preview.
   *
   * @param {string} content
   * @param {{toolName: string, toolCallId?: string, maxResultChars?: number}=} options
   */
  async persistIfLarge(content, options = {}) {
    const maxResultChars = options.maxResultChars ?? 20_000
    if (!Number.isFinite(maxResultChars) || content.length <= maxResultChars) {
      return {
        content,
        persisted: false,
      }
    }

    await this.ensureReady()
    const filename = `${options.toolCallId ?? createId(options.toolName ?? 'tool')}.txt`
    const filePath = join(this.toolResultsDir, filename)
    await writeFile(filePath, content, 'utf8')

    const preview = truncate(content, 2_000)
    return {
      content:
        `${PERSISTED_OUTPUT_TAG}\n` +
        `Output too large (${content.length} chars). Full output saved to: ${filePath}\n\n` +
        `Preview:\n${preview}\n` +
        `${PERSISTED_OUTPUT_CLOSED_TAG}`,
      persisted: true,
      filePath,
      preview,
      originalSize: content.length,
    }
  }
}
