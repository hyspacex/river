import { randomUUID } from 'node:crypto'

export function createId(prefix = 'msg') {
  return `${prefix}_${randomUUID()}`
}

export function estimateTokens(input) {
  const text = Array.isArray(input)
    ? input.map(item => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n')
    : typeof input === 'string'
      ? input
      : JSON.stringify(input)
  return Math.ceil(text.length / 4)
}

export function truncate(text, maxChars = 500) {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}…`
}

export function stableStringify(value) {
  return JSON.stringify(sortObject(value), null, 2)
}

function sortObject(value) {
  if (Array.isArray(value)) {
    return value.map(sortObject)
  }
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        acc[key] = sortObject(value[key])
        return acc
      }, {})
  }
  return value
}

export function keywordScore(haystack, query) {
  const normalizedHaystack = haystack.toLowerCase()
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map(term => term.trim())
    .filter(Boolean)

  let score = 0
  for (const term of terms) {
    if (normalizedHaystack.includes(term)) score += 1
  }
  return score
}

export function chunk(array, size) {
  const chunks = []
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size))
  }
  return chunks
}
