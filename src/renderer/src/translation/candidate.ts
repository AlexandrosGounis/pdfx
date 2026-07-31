import type { PageSegment } from '../ai/page-segments'
import type { PageEntry } from '../types'
import { extractPageSegments } from '../ai/page-segments'
import { loadSource, pagesFromSource } from '../pdfx/source'
import {
  rewritePageSegmentsDetailed,
  type RewriteDiagnostics,
  type RewriteOptions
} from '../pdfx/translate'
import type { TranslatedPageResponse } from './provider'
import { sha256 } from './hash'
import { comparePageArtwork } from './qa-artwork'
import { annotationIntegrityMessage } from './qa-annotations'
import {
  readEffectivePageGeometry,
  unreadableReplacementGlyphs,
  validateCandidateGeometry
} from './qa-geometry'
import type { TranslationGuarantees, TranslationIssue } from './types'

export interface CandidateResult {
  pageId: string
  bytes: Uint8Array
  hash: string
  guarantees: TranslationGuarantees
  issues: TranslationIssue[]
}

export interface CandidateValidationInput {
  pageId: string
  entry: PageEntry
  segments: readonly PageSegment[]
  response: TranslatedPageResponse
  candidateBytes: Uint8Array
  diagnostics: RewriteDiagnostics
}

export interface CandidateBuildInput {
  pageId: string
  entry: PageEntry
  segments: readonly PageSegment[]
  response: TranslatedPageResponse
  options?: RewriteOptions
}

const issuedCandidates = new WeakSet<CandidateResult>()

const blockingIssue = (
  pageId: string,
  code: TranslationIssue['code'],
  message: string
): TranslationIssue => ({ pageId, code, message, severity: 'blocking' })

function replacementIndexIssues(
  pageId: string,
  segments: readonly PageSegment[],
  response: TranslatedPageResponse
): TranslationIssue[] {
  const expected = segments.filter(({ text }) => text.trim().length > 0).map(({ index }) => index)
  const actual = response.replacements.map(({ segment }) => segment)
  const uniqueExpected = new Set(expected)
  const uniqueActual = new Set(actual)
  if (
    uniqueExpected.size !== expected.length ||
    uniqueActual.size !== actual.length ||
    actual.length !== expected.length ||
    actual.some((segment, index) => segment !== expected[index])
  ) {
    return [
      blockingIssue(
        pageId,
        'unknown-segment',
        `Replacement indices must exactly match source order [${expected.join(', ')}]; received [${actual.join(', ')}]`
      )
    ]
  }
  return []
}

function guaranteesFor(issues: readonly TranslationIssue[]): TranslationGuarantees {
  const blocking = issues.some(({ severity }) => severity === 'blocking')
  const warning = issues.some(({ severity }) => severity === 'warning')
  return {
    pdfStructure: blocking ? 'failed' : 'passed',
    layout: blocking ? 'failed' : warning ? 'warning' : 'passed',
    linguistic: 'not-reviewed'
  }
}

async function resultFor(
  pageId: string,
  bytes: Uint8Array,
  issues: TranslationIssue[]
): Promise<CandidateResult> {
  const owned = Uint8Array.from(bytes)
  const hash = await sha256(owned)
  const guarantees = Object.freeze(guaranteesFor(issues)) as TranslationGuarantees
  const frozenIssues = Object.freeze(
    issues.map((issue) => Object.freeze({ ...issue }))
  ) as unknown as TranslationIssue[]
  const result = {
    pageId,
    hash,
    guarantees,
    issues: frozenIssues
  } as CandidateResult
  Object.defineProperty(result, 'bytes', {
    enumerable: true,
    get: () => Uint8Array.from(owned)
  })
  issuedCandidates.add(result)
  return Object.freeze(result)
}

/**
 * Task 7 must call this on the persisted blob it reloads immediately before apply. Candidate
 * creation deliberately performs no persistence or apply operation itself.
 */
export async function candidateBlobMatchesHash(
  bytes: Uint8Array,
  expectedHash: string
): Promise<boolean> {
  try {
    return (await sha256(Uint8Array.from(bytes))) === expectedHash
  } catch {
    return false
  }
}

export async function candidateBytesMatchHash(candidate: CandidateResult): Promise<boolean> {
  return candidateBlobMatchesHash(candidate.bytes, candidate.hash)
}

export async function isCandidateEligible(candidate: CandidateResult): Promise<boolean> {
  try {
    return (
      issuedCandidates.has(candidate) &&
      candidate.guarantees.pdfStructure === 'passed' &&
      !candidate.issues.some(({ severity }) => severity === 'blocking') &&
      (await candidateBytesMatchHash(candidate))
    )
  } catch {
    return false
  }
}

export async function validatePageCandidate(
  input: CandidateValidationInput
): Promise<CandidateResult> {
  const ownedBytes = Uint8Array.from(input.candidateBytes)
  const issues = replacementIndexIssues(input.pageId, input.segments, input.response)
  if (input.diagnostics.unresolvedSegments.length > 0) {
    issues.push(
      blockingIssue(
        input.pageId,
        'font-fit',
        `Unresolved overflow in segment(s) ${input.diagnostics.unresolvedSegments.join(', ')} at minimum scale ${input.diagnostics.minimumScale.toFixed(3)}`
      )
    )
  }

  let candidateSource: Awaited<ReturnType<typeof loadSource>> | null = null
  try {
    candidateSource = await loadSource(ownedBytes)
    if (candidateSource.source.pdf.numPages !== 1) {
      issues.push(
        blockingIssue(
          input.pageId,
          'page-geometry',
          `Candidate contains ${candidateSource.source.pdf.numPages} pages; expected exactly one`
        )
      )
    }
    const [candidateEntry] = pagesFromSource(candidateSource.source, candidateSource.sizes, [0])
    const candidateSegments = await extractPageSegments(candidateEntry)
    const candidatePage = await candidateSource.source.pdf.getPage(1)
    const [sourceGeometry, candidateGeometry, annotationIssue] = await Promise.all([
      readEffectivePageGeometry(input.entry.source.bytes, input.entry.pageIndex),
      readEffectivePageGeometry(ownedBytes, 0),
      annotationIntegrityMessage({
        sourceBytes: input.entry.source.bytes,
        sourcePageIndex: input.entry.pageIndex,
        sourceNavigationTrusted: input.entry.source.navigationTrusted,
        candidateBytes: ownedBytes,
        candidatePageIndex: 0
      })
    ])
    issues.push(
      ...validateCandidateGeometry({
        pageId: input.pageId,
        sourceGeometry,
        candidateGeometry,
        sourceSegments: input.segments,
        candidateSegments,
        replacements: input.response.replacements
      })
    )
    if (annotationIssue) {
      issues.push(blockingIssue(input.pageId, 'page-geometry', annotationIssue))
    }

    const unreadableGlyphs = await unreadableReplacementGlyphs(
      candidatePage,
      input.response.replacements.map(({ text }) => text)
    )
    for (const run of unreadableGlyphs) {
      issues.push(
        blockingIssue(
          input.pageId,
          'font-fit',
          `Replacement uses missing or non-painted glyphs: ${run.slice(0, 80)}`
        )
      )
    }

    try {
      const metrics = await comparePageArtwork({
        sourceBytes: Uint8Array.from(input.entry.source.bytes),
        sourcePageIndex: input.entry.pageIndex,
        candidateBytes: ownedBytes,
        candidatePageIndex: 0,
        sourceTextRects: input.segments.map(({ rect }) => rect),
        candidateTextRects: candidateSegments.map(({ rect }) => rect)
      })
      if (metrics.warning) {
        issues.push({
          code: 'possible-artwork-drift',
          severity: 'warning',
          pageId: input.pageId,
          message: `Artwork shadow metric changedPixelRatio=${metrics.changedPixelRatio.toFixed(6)}, meanRgbDelta=${metrics.meanRgbDelta.toFixed(3)}`
        })
      }
    } catch (error) {
      issues.push({
        code: 'possible-artwork-drift',
        severity: 'warning',
        pageId: input.pageId,
        message: `Artwork shadow comparison unavailable: ${error instanceof Error ? error.message : String(error)}`
      })
    }
  } catch (error) {
    issues.push(
      blockingIssue(
        input.pageId,
        'unsupported-page',
        `Candidate PDF cannot be reloaded and extracted: ${error instanceof Error ? error.message : String(error)}`
      )
    )
  } finally {
    await candidateSource?.source.pdf.destroy().catch(() => undefined)
  }

  return resultFor(input.pageId, ownedBytes, issues)
}

export async function buildPageCandidate(input: CandidateBuildInput): Promise<CandidateResult> {
  const indexIssues = replacementIndexIssues(input.pageId, input.segments, input.response)
  if (indexIssues.length > 0) {
    return resultFor(input.pageId, Uint8Array.from(input.entry.source.bytes), indexIssues)
  }

  const byIndex = new Map(input.segments.map((segment) => [segment.index, segment]))
  const replacements = input.response.replacements.map((replacement) => ({
    segment: byIndex.get(replacement.segment) as PageSegment,
    text: replacement.text
  }))
  const rewritten = await rewritePageSegmentsDetailed(
    {
      ...input.entry,
      source: {
        ...input.entry.source,
        bytes: Uint8Array.from(input.entry.source.bytes)
      }
    },
    replacements,
    input.segments.map((segment) => ({ ...segment, rect: { ...segment.rect } })),
    input.options
  )

  return validatePageCandidate({
    pageId: input.pageId,
    entry: input.entry,
    segments: input.segments,
    response: input.response,
    candidateBytes: Uint8Array.from(rewritten.bytes),
    diagnostics: {
      minimumScale: rewritten.diagnostics.minimumScale,
      fallbackSegments: [...rewritten.diagnostics.fallbackSegments],
      unresolvedSegments: [...rewritten.diagnostics.unresolvedSegments]
    }
  })
}
