import { OPS } from 'pdfjs-dist'
import type { PDFPageProxy } from 'pdfjs-dist'
import type { PageSegment } from '../ai/page-segments'
import type { MarkRect } from '../edit/types'
import { compareCriticalTokens } from './critical-tokens'
import type { TranslationIssue } from './types'

const PAGE_BOX_EPSILON = 0.01
const OVERLAP_MIN_AREA_RATIO = 0.02

interface PageSignature {
  box: [number, number, number, number]
  rotation: number
}

const normalizedRotation = (rotation: number): number => ((rotation % 360) + 360) % 360

const pageSignature = (page: PDFPageProxy): PageSignature => ({
  box: [page.view[0], page.view[1], page.view[2], page.view[3]],
  rotation: normalizedRotation(page.rotate)
})

const samePageBox = (left: PageSignature, right: PageSignature): boolean =>
  left.rotation === right.rotation &&
  left.box.every((value, index) => Math.abs(value - right.box[index]) <= PAGE_BOX_EPSILON)

const normalizedText = (text: string): string => text.normalize('NFC').replace(/\s+/gu, ' ').trim()

const pageText = (segments: readonly PageSegment[]): string =>
  normalizedText(segments.map(({ text }) => text).join(' '))

const intersectionArea = (left: MarkRect, right: MarkRect): number => {
  const width = Math.max(
    0,
    Math.min(left.x + left.w, right.x + right.w) - Math.max(left.x, right.x)
  )
  const height = Math.max(
    0,
    Math.min(left.y + left.h, right.y + right.h) - Math.max(left.y, right.y)
  )
  return width * height
}

function suspiciousIntersectionCount(segments: readonly PageSegment[]): number {
  let count = 0
  for (let leftIndex = 0; leftIndex < segments.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < segments.length; rightIndex++) {
      const left = segments[leftIndex].rect
      const right = segments[rightIndex].rect
      const smallerArea = Math.min(left.w * left.h, right.w * right.h)
      if (
        smallerArea > 0 &&
        intersectionArea(left, right) / smallerArea >= OVERLAP_MIN_AREA_RATIO
      ) {
        count++
      }
    }
  }
  return count
}

export interface GeometryQaInput {
  pageId: string
  sourcePage: PDFPageProxy
  candidatePage: PDFPageProxy
  sourceSegments: readonly PageSegment[]
  candidateSegments: readonly PageSegment[]
  replacementTexts: readonly string[]
}

interface TextPaintState {
  fillAlpha: number
  strokeAlpha: number
  renderingMode: number
}

const visibleTextMode = (state: TextPaintState): boolean => {
  if (state.renderingMode === 3 || state.renderingMode === 7) return false
  if (state.renderingMode === 1 || state.renderingMode === 5) return state.strokeAlpha > 0
  if (state.renderingMode === 2 || state.renderingMode === 6) {
    return state.fillAlpha > 0 || state.strokeAlpha > 0
  }
  return state.fillAlpha > 0
}

/**
 * PDF.js exposes actual decoded glyph membership and the effective text-paint operators. This
 * catches missing font glyphs and invisible replacement runs without turning raster thresholds
 * into a blocking decision.
 */
export async function unreadableReplacementGlyphs(
  page: PDFPageProxy,
  replacementTexts: readonly string[]
): Promise<string[]> {
  const expected = replacementTexts.map(normalizedText)
  const operators = await page.getOperatorList()
  let state: TextPaintState = { fillAlpha: 1, strokeAlpha: 1, renderingMode: 0 }
  const stack: TextPaintState[] = []
  const unreadable: string[] = []
  for (const [index, operator] of operators.fnArray.entries()) {
    const args = operators.argsArray[index] as unknown[] | null
    if (operator === OPS.save) {
      stack.push({ ...state })
      continue
    }
    if (operator === OPS.restore) {
      state = stack.pop() ?? state
      continue
    }
    if (operator === OPS.setTextRenderingMode) {
      const mode = args?.[0]
      if (typeof mode === 'number') state.renderingMode = mode
      continue
    }
    if (operator === OPS.setGState) {
      const entries = args?.[0]
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (!Array.isArray(entry)) continue
        const [key, value] = entry
        if (key === 'ca' && typeof value === 'number') state.fillAlpha = value
        if (key === 'CA' && typeof value === 'number') state.strokeAlpha = value
      }
      continue
    }
    if (operator !== OPS.showText) continue
    const glyphs = args?.[0]
    if (!Array.isArray(glyphs)) continue
    const run = normalizedText(
      glyphs
        .map((glyph) =>
          typeof glyph === 'object' &&
          glyph !== null &&
          'unicode' in glyph &&
          typeof glyph.unicode === 'string'
            ? glyph.unicode
            : ''
        )
        .join('')
    )
    if (
      run.length === 0 ||
      !expected.some((replacement) => replacement.includes(run) || run.includes(replacement))
    ) {
      continue
    }
    const missingGlyph = glyphs.some(
      (glyph) =>
        typeof glyph === 'object' &&
        glyph !== null &&
        'unicode' in glyph &&
        typeof glyph.unicode === 'string' &&
        !/\s/u.test(glyph.unicode) &&
        'isInFont' in glyph &&
        glyph.isInFont === false
    )
    if (missingGlyph || !visibleTextMode(state)) unreadable.push(run)
  }
  return unreadable
}

export function validateCandidateGeometry(input: GeometryQaInput): TranslationIssue[] {
  const issues: TranslationIssue[] = []
  if (!samePageBox(pageSignature(input.sourcePage), pageSignature(input.candidatePage))) {
    issues.push({
      code: 'page-geometry',
      severity: 'blocking',
      pageId: input.pageId,
      message: 'Candidate page box or rotation differs from the source page'
    })
  }

  const sourceText = pageText(input.sourceSegments)
  const candidateText = pageText(input.candidateSegments)
  for (const mismatch of compareCriticalTokens(sourceText, candidateText)) {
    issues.push({
      code: 'missing-token',
      severity: 'blocking',
      pageId: input.pageId,
      message: `Protected token ${mismatch.token} has multiplicity ${mismatch.actual}; expected ${mismatch.expected}`
    })
  }

  for (const replacement of input.replacementTexts) {
    const expected = normalizedText(replacement)
    if (expected.length > 0 && !candidateText.includes(expected)) {
      issues.push({
        code: 'font-fit',
        severity: 'blocking',
        pageId: input.pageId,
        message: `Replacement is not readable after candidate extraction: ${expected.slice(0, 80)}`
      })
    }
  }

  const sourceIntersections = suspiciousIntersectionCount(input.sourceSegments)
  const candidateIntersections = suspiciousIntersectionCount(input.candidateSegments)
  if (candidateIntersections > sourceIntersections) {
    issues.push({
      code: 'possible-overlap',
      severity: 'warning',
      pageId: input.pageId,
      message: `Candidate introduces ${candidateIntersections - sourceIntersections} suspicious text rectangle intersection(s)`
    })
  }

  return issues
}
