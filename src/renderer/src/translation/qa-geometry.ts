import { OPS } from 'pdfjs-dist'
import type { PDFPageProxy } from 'pdfjs-dist'
import { PDFDocument } from 'pdf-lib'
import type { PageSegment } from '../ai/page-segments'
import type { MarkRect } from '../edit/types'
import { CHAIN_GAP_MAX_EM } from '../pdfx/translate-fit'
import { normalizeFontName } from '../pdfx/source-fonts'
import { compareCriticalTokens } from './critical-tokens'
import type { TranslationIssue } from './types'

const PAGE_BOX_EPSILON = 0.01
const OVERLAP_MIN_AREA_RATIO = 0.02

type Box = [number, number, number, number]

export interface EffectivePageGeometry {
  mediaBox: Box
  cropBox: Box
  bleedBox: Box
  trimBox: Box
  artBox: Box
  rotation: number
}

const normalizedRotation = (rotation: number): number => ((rotation % 360) + 360) % 360

const boxTuple = (box: { x: number; y: number; width: number; height: number }): Box => [
  box.x,
  box.y,
  box.width,
  box.height
]

export async function readEffectivePageGeometry(
  bytes: Uint8Array,
  pageIndex: number
): Promise<EffectivePageGeometry> {
  const document = await PDFDocument.load(Uint8Array.from(bytes), { ignoreEncryption: true })
  const page = document.getPage(pageIndex)
  return {
    mediaBox: boxTuple(page.getMediaBox()),
    cropBox: boxTuple(page.getCropBox()),
    bleedBox: boxTuple(page.getBleedBox()),
    trimBox: boxTuple(page.getTrimBox()),
    artBox: boxTuple(page.getArtBox()),
    rotation: normalizedRotation(page.getRotation().angle)
  }
}

const sameBox = (left: Box, right: Box): boolean =>
  left.every((value, index) => Math.abs(value - right[index]) <= PAGE_BOX_EPSILON)

const samePageGeometry = (left: EffectivePageGeometry, right: EffectivePageGeometry): boolean =>
  left.rotation === right.rotation &&
  sameBox(left.mediaBox, right.mediaBox) &&
  sameBox(left.cropBox, right.cropBox) &&
  sameBox(left.bleedBox, right.bleedBox) &&
  sameBox(left.trimBox, right.trimBox) &&
  sameBox(left.artBox, right.artBox)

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
  sourceGeometry: EffectivePageGeometry
  candidateGeometry: EffectivePageGeometry
  sourceSegments: readonly PageSegment[]
  candidateSegments: readonly PageSegment[]
  replacements: readonly { segment: number; text: string }[]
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

const sameReflowStyle = (left: PageSegment, right: PageSegment): boolean =>
  left.family === right.family &&
  left.bold === right.bold &&
  left.italic === right.italic &&
  left.condensed === right.condensed &&
  normalizeFontName(left.fontName) === normalizeFontName(right.fontName) &&
  Math.abs(left.fontSize - right.fontSize) < 0.25

function reflowGroups(segments: readonly PageSegment[], visualWidth: number): PageSegment[][] {
  const parent = segments.map((_, index) => index)
  const find = (index: number): number => {
    if (parent[index] !== index) parent[index] = find(parent[index])
    return parent[index]
  }
  const union = (left: number, right: number): void => {
    const leftRoot = find(left)
    const rightRoot = find(right)
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot
  }
  for (let left = 0; left < segments.length; left++) {
    for (let right = left + 1; right < segments.length; right++) {
      const a = segments[left]
      const b = segments[right]
      if (a.block !== b.block || !sameReflowStyle(a, b)) continue
      const tolerance = CHAIN_GAP_MAX_EM * Math.max(a.fontSize, b.fontSize)
      const connected =
        a.line === b.line
          ? Math.max(
              0,
              Math.max(a.baselineX, b.baselineX) * visualWidth -
                Math.min(
                  a.baselineX * visualWidth + a.widthPts,
                  b.baselineX * visualWidth + b.widthPts
                )
            ) <= tolerance
          : Math.abs(a.baselineX - b.baselineX) * visualWidth <= tolerance
      if (connected) union(left, right)
    }
  }
  const groups = new Map<number, PageSegment[]>()
  for (const [index, segment] of segments.entries()) {
    const root = find(index)
    const group = groups.get(root) ?? []
    group.push(segment)
    groups.set(root, group)
  }
  return [...groups.values()]
}

const sameVisualStyle = (left: PageSegment, right: PageSegment): boolean =>
  left.family === right.family &&
  left.bold === right.bold &&
  left.italic === right.italic &&
  left.condensed === right.condensed

function sourceDistance(candidate: PageSegment, source: PageSegment): number {
  const horizontal =
    candidate.baselineX < source.rect.x
      ? source.rect.x - candidate.baselineX
      : candidate.baselineX > source.rect.x + source.rect.w
        ? candidate.baselineX - (source.rect.x + source.rect.w)
        : 0
  return Math.abs(candidate.baselineY - source.baselineY) * 4 + horizontal
}

function validateReplacementRegions(input: GeometryQaInput): TranslationIssue[] {
  const replacementByIndex = new Map(
    input.replacements.map((replacement) => [replacement.segment, replacement.text])
  )
  const crop = input.sourceGeometry.cropBox
  const rotated = input.sourceGeometry.rotation === 90 || input.sourceGeometry.rotation === 270
  const visualWidth = rotated ? crop[3] : crop[2]
  const groups = reflowGroups(input.sourceSegments, visualWidth)
  const assigned = new Map<PageSegment[], PageSegment[]>()
  for (const candidate of input.candidateSegments) {
    const styledSources = input.sourceSegments.filter((source) =>
      sameVisualStyle(candidate, source)
    )
    const sources = styledSources.length > 0 ? styledSources : input.sourceSegments
    const nearest = [...sources].sort(
      (left, right) => sourceDistance(candidate, left) - sourceDistance(candidate, right)
    )[0]
    const group = groups.find((candidateGroup) => candidateGroup.includes(nearest))
    if (!group) continue
    const members = assigned.get(group) ?? []
    members.push(candidate)
    assigned.set(group, members)
  }

  const issues: TranslationIssue[] = []
  for (const group of groups) {
    const orderedSources = [...group].sort((left, right) => left.index - right.index)
    const expected = normalizedText(
      orderedSources.map(({ index }) => replacementByIndex.get(index) ?? '').join(' ')
    )
    const source = normalizedText(orderedSources.map(({ text }) => text).join(' '))
    const actual = normalizedText(
      (assigned.get(group) ?? [])
        .sort((left, right) => left.index - right.index)
        .map(({ text }) => text)
        .join(' ')
    )
    if (actual === expected) continue
    issues.push({
      code: 'font-fit',
      severity: 'blocking',
      pageId: input.pageId,
      message:
        expected !== source && actual === source
          ? `Source text remains in its rewritten region instead of replacement: ${expected.slice(0, 80)}`
          : `Replacement is not readable in its rewritten region: ${expected.slice(0, 80)}`
    })
  }
  return issues
}

export function validateCandidateGeometry(input: GeometryQaInput): TranslationIssue[] {
  const issues: TranslationIssue[] = []
  if (!samePageGeometry(input.sourceGeometry, input.candidateGeometry)) {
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

  issues.push(...validateReplacementRegions(input))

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
