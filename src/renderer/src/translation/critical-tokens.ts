export interface CriticalTokenMismatch {
  token: string
  expected: number
  actual: number
}

const CRITICAL_TOKEN_PATTERN =
  /(?<url>https?:\/\/[^\s<>"']+)|(?<percentage>[+-]?\d+(?:[.,]\d+)*\s*%)|(?<citation>\[\s*\d+(?:\s*[,;]\s*\d+)*\s*\]|\(\s*\d+(?:\s*[,;]\s*\d+)*\s*\)|[⁰¹²³⁴⁵⁶⁷⁸⁹]+)|(?<form>(?<![\p{L}\d_/-])(?=[\p{L}\d_/-]*\p{L})(?=[\p{L}\d_/-]*\d)[\p{L}\d_/-]+(?![\p{L}\d_/-]))|(?<allCaps>(?<![\p{L}\p{N}_])(?=(?:[\p{Lu}\d_-]*\p{Lu}){2})[\p{Lu}\d]+(?:[_-][\p{Lu}\d]+)*(?![\p{L}\p{N}_]))|(?<number>[+-]?\d+(?:[.,]\d+)*)|(?<symbol>[®™©])/gu

function normalizeNumericToken(token: string): string {
  const decimal = /^([+-]?\d+)([.,])(\d+)$/u.exec(token)
  if (!decimal) return token
  const zeroInteger = /^[+-]?0+$/u.test(decimal[1])
  if (decimal[3].length === 3 && !zeroInteger) return token
  return `${decimal[1]}.${decimal[3]}`
}

function normalizeToken(match: RegExpExecArray): string {
  const groups = match.groups ?? {}
  if (groups.url) {
    return groups.url.replace(/[),.;:!?]+$/u, '')
  }
  if (groups.percentage) {
    return `${normalizeNumericToken(groups.percentage.replace(/\s*%$/u, ''))}%`
  }
  if (groups.number) {
    return normalizeNumericToken(groups.number)
  }
  if (groups.citation?.startsWith('[')) {
    return `[${groups.citation.slice(1, -1).replace(/\s+/gu, '')}]`
  }
  if (groups.citation?.startsWith('(')) {
    return `(${groups.citation.slice(1, -1).replace(/\s+/gu, '')})`
  }
  return match[0]
}

export function extractCriticalTokens(source: string): string[] {
  const tokens: string[] = []
  for (const match of source.matchAll(CRITICAL_TOKEN_PATTERN)) {
    const normalized = normalizeToken(match)
    if (normalized.length > 0) tokens.push(normalized)
  }
  return tokens
}

function tokenCounts(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1)
  }
  return counts
}

export function compareCriticalTokens(source: string, translated: string): CriticalTokenMismatch[] {
  const expectedTokens = extractCriticalTokens(source)
  const actualTokens = extractCriticalTokens(translated)
  const expectedCounts = tokenCounts(expectedTokens)
  const actualCounts = tokenCounts(actualTokens)
  const orderedTokens = [
    ...new Set([...expectedTokens, ...actualTokens.filter((token) => !expectedCounts.has(token))])
  ]

  return orderedTokens.flatMap((token) => {
    const expected = expectedCounts.get(token) ?? 0
    const actual = actualCounts.get(token) ?? 0
    return expected === actual ? [] : [{ token, expected, actual }]
  })
}
