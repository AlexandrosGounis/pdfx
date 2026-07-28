import { existsSync, readFileSync } from 'fs'
import { resolve } from 'path'

const FORWARDED_KEYS = [
  'PDFX_AI_PROVIDER',
  'PDFX_AI_MODEL',
  'PDFX_AI_BASE_URL',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY'
] as const

const SECRET_SUFFIX = '_API_KEY'

function cleanValue(raw: string): string {
  let value = raw.trim()
  const hash = value.search(/\s#/)
  if (hash >= 0) value = value.slice(0, hash).trim()
  if (value.length >= 2 && `"'`.includes(value[0]) && value.endsWith(value[0])) {
    value = value.slice(1, -1)
  }
  return value
}

function parse(content: string): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const line of content.split('\n')) {
    let trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('export ')) trimmed = trimmed.slice('export '.length).trim()
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    vars[trimmed.slice(0, eq).trim()] = cleanValue(trimmed.slice(eq + 1))
  }
  return vars
}

function readVars(rootDir: string): Record<string, string> {
  const file = resolve(rootDir, '.dev.vars')
  return existsSync(file) ? parse(readFileSync(file, 'utf8')) : {}
}

// The renderer CSP whitelists provider hosts explicitly; a custom PDFX_AI_BASE_URL
// needs its origin added or the request is blocked before it leaves the page.
export function aiBaseOrigin(rootDir: string): string {
  const raw = (readVars(rootDir).PDFX_AI_BASE_URL ?? '').trim()
  if (!raw) return ''
  let origin: string
  try {
    origin = new URL(raw).origin
  } catch {
    console.warn(`[dev-vars] PDFX_AI_BASE_URL is not a valid URL, ignoring: ${raw}`)
    return ''
  }
  // Opaque origins stringify to "null" (e.g. a scheme the URL parser accepts but cannot
  // origin-qualify); emitting that as a CSP source would silently widen nothing.
  if (origin === 'null') {
    console.warn(`[dev-vars] PDFX_AI_BASE_URL has no usable origin, ignoring: ${raw}`)
    return ''
  }
  return origin
}

const CSP_MARKER = "connect-src 'self'"

export function cspWithAiBase(html: string, rootDir: string): string {
  const origin = aiBaseOrigin(rootDir)
  if (!origin) return html
  if (!html.includes(CSP_MARKER)) {
    console.warn(
      `[dev-vars] CSP marker "${CSP_MARKER}" not found in index.html — ${origin} was NOT ` +
        'whitelisted and AI requests will be blocked. Update CSP_MARKER in dev-vars.ts.'
    )
    return html
  }
  return html.replace(CSP_MARKER, `${CSP_MARKER} ${origin}`)
}

export function devVarsDefine(rootDir: string, command: 'serve' | 'build'): Record<string, string> {
  const vars = readVars(rootDir)
  const define: Record<string, string> = {}
  const embed = process.env.PDFX_EMBED_AI_KEYS === '1'
  for (const key of FORWARDED_KEYS) {
    const secret = key.endsWith(SECRET_SUFFIX)
    const omit = command === 'build' && secret && !embed
    define[`import.meta.env.${key}`] = JSON.stringify(omit ? '' : (vars[key] ?? ''))
    if (secret && command === 'build' && (vars[key] ?? '').length > 0) {
      console.warn(
        embed
          ? `[dev-vars] PDFX_EMBED_AI_KEYS=1 — baking ${key} into this build; do NOT distribute it.`
          : `[dev-vars] ${key} is set in .dev.vars but is never baked into builds.`
      )
    }
  }
  return define
}
