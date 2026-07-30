import {
  classifyPageSegments,
  type PageSegment,
  type TranslationPageKind
} from '../ai/page-segments'
import type { OcrWord } from '../ocr/types'
import { extractCriticalTokens } from './critical-tokens'

export interface TranslationDocumentPlan {
  sourceHash: string
  targetLanguage: string
  protectedTokens: string[]
  repeatedTerms: string[]
  pages: Array<{
    pageId: string
    kind: 'text-native' | 'ocr-review' | 'unsupported'
    segments: PageSegment[]
  }>
}

export interface TranslationPreflightPage {
  pageId: string
  segments: readonly PageSegment[]
  ocrWords?: readonly OcrWord[]
}

export interface TranslationPreflightInput {
  sourceHash: string
  targetLanguage: string
  pages: readonly TranslationPreflightPage[]
}

interface WordOccurrence {
  text: string
  key: string
  properNameCandidate: boolean
}

const WORD_PATTERN = /\p{L}+(?:['’‑-]\p{L}+)*/gu

function isSentenceInitial(source: string, index: number): boolean {
  let cursor = index - 1
  while (cursor >= 0) {
    if (source[cursor] === '\n') return true
    if (!/\s/u.test(source[cursor])) break
    cursor--
  }
  return cursor < 0 || /[.!?]/u.test(source[cursor])
}

function isProperNameCandidate(source: string, match: RegExpExecArray): boolean {
  const [word] = match
  const capitalized = /^(?=[\p{L}\p{M}'’‑-]*\p{Ll})\p{Lu}[\p{L}\p{M}'’‑-]+$/u.test(word)
  if (!capitalized) return false

  const strongCompound = /['’‑-]\p{Lu}/u.test(word)
  return strongCompound || !isSentenceInitial(source, match.index)
}

function sourceWords(source: string): WordOccurrence[] {
  return Array.from(source.matchAll(WORD_PATTERN), (match) => ({
    text: match[0],
    key: match[0].toLowerCase(),
    properNameCandidate: isProperNameCandidate(source, match)
  }))
}

function collectContextTerms(source: string): string[] {
  const words = sourceWords(source)
  const counts = new Map<string, number>()
  for (const word of words) {
    counts.set(word.key, (counts.get(word.key) ?? 0) + 1)
  }

  const seen = new Set<string>()
  const terms: string[] = []
  for (const word of words) {
    if (seen.has(word.key)) continue
    if ((counts.get(word.key) ?? 0) >= 2 || word.properNameCandidate) {
      seen.add(word.key)
      terms.push(word.text)
    }
  }
  return terms
}

function cloneSegment(segment: PageSegment): PageSegment {
  return { ...segment, rect: { ...segment.rect } }
}

function freezeTranslationDocumentPlan(plan: TranslationDocumentPlan): TranslationDocumentPlan {
  Object.freeze(plan.protectedTokens)
  Object.freeze(plan.repeatedTerms)
  for (const page of plan.pages) {
    for (const segment of page.segments) {
      Object.freeze(segment.rect)
      Object.freeze(segment)
    }
    Object.freeze(page.segments)
    Object.freeze(page)
  }
  Object.freeze(plan.pages)
  return Object.freeze(plan)
}

export function buildTranslationDocumentPlan(
  input: TranslationPreflightInput
): TranslationDocumentPlan {
  const pages = input.pages.map((page) => {
    const classified = classifyPageSegments(page.segments, page.ocrWords)
    return {
      pageId: page.pageId,
      kind: classified.kind,
      segments: classified.segments.map(cloneSegment)
    }
  })
  const source = pages
    .map((page) => page.segments.map((segment) => segment.text).join(' '))
    .join('\n')

  return freezeTranslationDocumentPlan({
    sourceHash: input.sourceHash,
    targetLanguage: input.targetLanguage,
    protectedTokens: extractCriticalTokens(source),
    repeatedTerms: collectContextTerms(source),
    pages
  })
}

export function preflightTranslationDocument(
  input: TranslationPreflightInput
): TranslationDocumentPlan {
  const plan = buildTranslationDocumentPlan(input)
  const excluded = plan.pages.filter(
    (
      page
    ): page is (typeof plan.pages)[number] & {
      kind: Exclude<TranslationPageKind, 'text-native'>
    } => page.kind !== 'text-native'
  )

  if (excluded.length > 0) {
    throw new Error(
      `Translation preflight rejected selected pages: ${excluded
        .map((page) => `${page.pageId}: ${page.kind}`)
        .join(', ')}`
    )
  }

  return plan
}

export function runWithTranslationPreflight<T>(
  input: TranslationPreflightInput,
  consumer: (plan: TranslationDocumentPlan) => T
): T {
  return consumer(preflightTranslationDocument(input))
}
