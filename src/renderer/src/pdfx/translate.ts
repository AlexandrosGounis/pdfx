import { PDFDocument, PDFNumber, PDFOperator, PDFOperatorNames, degrees, rgb } from 'pdf-lib'
import type { PDFPage } from 'pdf-lib'
import type { Mark, MarkRect } from '../edit/types'
import type { PageEntry } from '../types'
import type { PageSegment } from '../ai/page-segments'
import { buildRedactedSourcePage } from './redact'
import type { RemovedGlyphInfo } from './redact/scrub'
import { normalizeRotation, visualPointToUser, visualRectToUser } from './redact/geometry'
import { createFontPicker } from './translate-fonts'
import type { PickedFont } from './translate-fonts'
import {
  CHAIN_GAP_MAX_EM,
  breaksPositionChain,
  diagnoseSegmentFits,
  fitSegments,
  needsSampledColor,
  safeWidth
} from './translate-fit'
import type { FitContext, FitInput, FittedSegment } from './translate-fit'
import { buildOccupancy } from './translate-occupancy'
import { buildSampler } from './translate-sample'
import type { PageSampler } from './translate-sample'
import { extractPageFontFiles, normalizeFontName } from './source-fonts'
import { preserveCandidateNavigation } from './navigation'

// Used only when the page cannot be sampled at all; a sampled background is always preferred.
const COVER_FALLBACK = rgb(1, 1, 1)

export interface SegmentReplacement {
  segment: PageSegment
  text: string
}

interface ScrubbedPage {
  doc: PDFDocument
  glyphs: RemovedGlyphInfo[]
  bytes: Uint8Array | null
  /** Built when the cover path needed it; reused rather than rasterizing the page twice. */
  sampler: PageSampler | null
}

async function copySinglePage(entry: PageEntry): Promise<PDFDocument> {
  const source = await PDFDocument.load(entry.source.bytes, { ignoreEncryption: true })
  const temp = await PDFDocument.create()
  const [page] = await temp.copyPages(source, [entry.pageIndex])
  temp.addPage(page)
  return temp
}

/**
 * Samples the page as the reader sees it, straight from the document already open for this
 * entry: a fresh parse would cost a full document load, and a pdf-lib copy would leave the
 * catalog's /OCProperties behind, making layers the reader has hidden show up in the sample.
 */
const samplePage = (entry: PageEntry): Promise<PageSampler | null> =>
  buildSampler(entry.source.pdf, entry.pageIndex + 1)

async function scrubbedPageDoc(
  entry: PageEntry,
  rects: MarkRect[],
  lineFillRects: MarkRect[],
  coverOnly: boolean
): Promise<ScrubbedPage> {
  if (!coverOnly) {
    const glyphs: RemovedGlyphInfo[] = []
    // The line-fill rects (unchanged neighbours redrawn so their line can reflow) are only
    // removed on the surgical path; the cover fallback must not paint boxes over text the
    // user never asked to touch.
    const marks: Mark[] = [
      {
        id: crypto.randomUUID(),
        kind: 'redact',
        color: 'black',
        rects: [...rects, ...lineFillRects]
      }
    ]
    const scrubbed = await buildRedactedSourcePage(entry, marks, undefined, {
      // Repaint, not redaction: the text is replaced, so artwork under the rects must survive.
      mode: 'repaint',
      allowAnnotations: true,
      onRemovedGlyph: (glyph) => glyphs.push(glyph)
    })
    // Invisible text (Tr 3) is an OCR layer laid over a scan: the words the reader sees are
    // pixels in the image, not the glyphs just deleted. Editing the content stream would strip
    // the searchable layer, leave the scanned words on the page, and stack the translation on
    // top of them — so fall through and cover the area instead.
    if (scrubbed && !glyphs.some((glyph) => glyph.invisible)) {
      return {
        doc: await PDFDocument.load(scrubbed.bytes),
        glyphs,
        bytes: scrubbed.bytes,
        sampler: null
      }
    }
  }
  const doc = await copySinglePage(entry)
  const page = doc.getPage(0)
  const box = page.getCropBox()
  const rot = normalizeRotation(page.getRotation().angle)
  // Sample the page as it stands, before any cover rectangle changes what is underneath.
  const sampler = await samplePage(entry)
  for (const rect of rects) {
    const user = visualRectToUser(rect, box, rot)
    const sampled = sampler?.background(user) ?? null
    page.drawRectangle({
      x: user.x,
      y: user.y,
      width: user.w,
      height: user.h,
      color: sampled ? rgb(sampled[0], sampled[1], sampled[2]) : COVER_FALLBACK
    })
  }
  return { doc, glyphs: [], bytes: null, sampler }
}

const horizontalScaling = (percent: number): PDFOperator =>
  PDFOperator.of(PDFOperatorNames.SetTextHorizontalScaling, [PDFNumber.of(percent)])

function drawFitted(page: PDFPage, fitted: FittedSegment): void {
  const box = page.getCropBox()
  const rot = normalizeRotation(page.getRotation().angle)
  const position = visualPointToUser(
    fitted.visualX ?? fitted.segment.baselineX,
    fitted.segment.baselineY,
    box,
    rot
  )
  if (fitted.scale !== 1) page.pushOperators(horizontalScaling(fitted.scale * 100))
  page.drawText(fitted.text, {
    x: position.x,
    y: position.y,
    size: fitted.size,
    font: fitted.font,
    color: rgb(fitted.color[0], fitted.color[1], fitted.color[2]),
    rotate: degrees(rot)
  })
  if (fitted.scale !== 1) page.pushOperators(horizontalScaling(100))
}

function nextReplacedStarts(inputs: FitInput[], page: PDFPage): Map<number, number> {
  const box = page.getCropBox()
  const rot = normalizeRotation(page.getRotation().angle)
  const starts = new Map<number, number>()
  const byLine = new Map<number, FitInput[]>()
  for (const input of inputs) {
    const list = byLine.get(input.segment.line) ?? []
    list.push(input)
    byLine.set(input.segment.line, list)
  }
  for (const list of byLine.values()) {
    list.sort((a, b) => a.segment.baselineX - b.segment.baselineX)
    for (let i = 0; i + 1 < list.length; i++) {
      const next = list[i + 1].segment
      starts.set(
        list[i].segment.index,
        visualPointToUser(next.baselineX, next.baselineY, box, rot).x
      )
    }
  }
  return starts
}

export interface RewriteOptions {
  coverOnly?: boolean
}

export interface RewriteDiagnostics {
  minimumScale: number
  fallbackSegments: number[]
  unresolvedSegments: number[]
}

/**
 * Everything that decides which font a segment gets: the source face it came from, plus the
 * style flags the substitution ladder keys on. Subset tags are normalized away so two subsets
 * of one face count as the same group.
 */
const styleFontKey = (s: PageSegment): string =>
  [
    normalizeFontName(s.fontName),
    s.family,
    s.bold ? 'b' : '',
    s.italic ? 'i' : '',
    s.condensed ? 'c' : ''
  ].join('|')

const ADJACENT_MARKER =
  /^(?:\d+|[⁰¹²³⁴⁵⁶⁷⁸⁹]+|\[\s*\d+(?:\s*[,;]\s*\d+)*\s*\]|\(\s*\d+(?:\s*[,;]\s*\d+)*\s*\)|[*†‡]+)$/u

const isAdjacentMarker = (text: string): boolean => ADJACENT_MARKER.test(text.trim())

function adjacentMarkerAnchor(
  candidate: PageSegment,
  replacements: SegmentReplacement[],
  visualWidth: number
): PageSegment | undefined {
  if (!isAdjacentMarker(candidate.text)) return undefined
  return replacements
    .map((replacement) => replacement.segment)
    .filter((segment) => {
      if (segment.block !== candidate.block || candidate.fontSize > 0.75 * segment.fontSize) {
        return false
      }
      const anchorEnd = segment.baselineX + segment.widthPts / visualWidth
      const horizontalGap = Math.abs(candidate.baselineX - anchorEnd) * visualWidth
      const verticalOverlap =
        Math.min(segment.rect.y + segment.rect.h, candidate.rect.y + candidate.rect.h) -
        Math.max(segment.rect.y, candidate.rect.y)
      return horizontalGap <= 0.35 * segment.fontSize && verticalOverlap > 0
    })
    .sort((a, b) => {
      const aEnd = a.baselineX + a.widthPts / visualWidth
      const bEnd = b.baselineX + b.widthPts / visualWidth
      return Math.abs(candidate.baselineX - aEnd) - Math.abs(candidate.baselineX - bEnd)
    })[0]
}

/**
 * Structured providers return every source segment, including unchanged superscripts. Give a
 * small adjacent marker its anchor's line before fitting so the normal line chain moves it after
 * translated text. The replacement itself is rewritten in place: it is never appended or drawn
 * twice, and its original baseline remains intact.
 */
function reanchorReplacementMarkers(
  replacements: SegmentReplacement[],
  allSegments: PageSegment[],
  visualWidth: number
): SegmentReplacement[] {
  const sourceByIndex = new Map(allSegments.map((segment) => [segment.index, segment]))
  return replacements.map((replacement) => {
    const source = sourceByIndex.get(replacement.segment.index) ?? replacement.segment
    const anchor = adjacentMarkerAnchor(source, replacements, visualWidth)
    return anchor
      ? {
          ...replacement,
          segment: { ...replacement.segment, line: anchor.line }
        }
      : replacement
  })
}

/**
 * Unchanged segments that share a line with a replacement. Translated text rarely has the
 * original's width, so anything anchored further along the line (a styled metric, a bold
 * span) would keep its old x and leave a hole or collide. Redrawing the whole line lets the
 * segments chain along the new widths instead.
 */
export function lineFillReplacements(
  replacements: SegmentReplacement[],
  allSegments: PageSegment[],
  visualWidth: number
): SegmentReplacement[] {
  const lines = new Set(replacements.map((r) => r.segment.line))
  const replaced = new Set(replacements.map((r) => r.segment.index))
  const fill = allSegments
    .filter((s) => lines.has(s.line) && !replaced.has(s.index) && s.text.trim().length > 0)
    .map((segment) => ({ segment, text: segment.text }))

  const included = new Set(fill.map((r) => r.segment.index))
  for (const candidate of allSegments) {
    if (
      replaced.has(candidate.index) ||
      included.has(candidate.index) ||
      !isAdjacentMarker(candidate.text)
    ) {
      continue
    }
    const anchor = adjacentMarkerAnchor(candidate, replacements, visualWidth)
    if (!anchor) continue
    fill.push({
      segment: { ...candidate, line: anchor.line },
      text: candidate.text
    })
    included.add(candidate.index)
  }
  return fill
}

/**
 * Re-anchor each multi-segment line: the first segment keeps its position, every following
 * one starts where the previous fitted text ends plus the line's original inter-segment gap.
 * Tab-stop-sized gaps break the chain — what follows them keeps its absolute position.
 */
function chainLinePositions(fitted: FittedSegment[], page: PDFPage): void {
  const box = page.getCropBox()
  const rot = normalizeRotation(page.getRotation().angle)
  const vw = rot === 90 || rot === 270 ? box.height : box.width
  const byLine = new Map<number, FittedSegment[]>()
  for (const f of fitted) {
    const list = byLine.get(f.segment.line) ?? []
    list.push(f)
    byLine.set(f.segment.line, list)
  }
  for (const list of byLine.values()) {
    if (list.length < 2) continue
    list.sort((a, b) => a.segment.baselineX - b.segment.baselineX)
    let prevNewEnd: number | null = null
    let prevOrigEnd: number | null = null
    for (const f of list) {
      const origStart = f.segment.baselineX
      const drawnWidth = (safeWidth(f.font, f.text, f.size) * f.widthSafety * f.scale) / vw
      const gap = prevOrigEnd !== null ? Math.max(0, origStart - prevOrigEnd) : 0
      const tabStop = breaksPositionChain(gap * vw, f.segment.fontSize)
      if (prevNewEnd !== null && prevOrigEnd !== null && !tabStop) {
        f.visualX = prevNewEnd + gap
        prevNewEnd = f.visualX + drawnWidth
      } else {
        prevNewEnd = origStart + drawnWidth
      }
      prevOrigEnd = origStart + f.segment.widthPts / vw
    }
  }
}

interface OriginalPositionChain {
  start: number
  right: number
  fontSize: number
  members: PageSegment[]
}

/**
 * Finds the original right edge of each paragraph lane without letting a left column borrow
 * width from a right column in the same extraction block. Chains from different lines share
 * a lane only when their starting positions are within the same 2.5 em tolerance used for
 * inline tab stops.
 */
function segmentFlowRights(segments: PageSegment[], visualWidth: number): Map<number, number> {
  const byBlockLine = new Map<string, PageSegment[]>()
  for (const segment of segments) {
    const key = `${segment.block}:${segment.line}`
    const list = byBlockLine.get(key) ?? []
    list.push(segment)
    byBlockLine.set(key, list)
  }

  const byBlock = new Map<number, OriginalPositionChain[]>()
  for (const list of byBlockLine.values()) {
    list.sort((a, b) => a.baselineX - b.baselineX)
    let members: PageSegment[] = []
    const flush = (): void => {
      if (members.length === 0) return
      const block = members[0].block
      const chains = byBlock.get(block) ?? []
      chains.push({
        start: members[0].baselineX * visualWidth,
        right: Math.max(
          ...members.map((segment) => segment.baselineX * visualWidth + segment.widthPts)
        ),
        fontSize: members[0].fontSize,
        members
      })
      byBlock.set(block, chains)
      members = []
    }
    for (const segment of list) {
      const previous = members[members.length - 1]
      if (previous) {
        const previousRight = previous.baselineX * visualWidth + previous.widthPts
        const gap = Math.max(0, segment.baselineX * visualWidth - previousRight)
        if (breaksPositionChain(gap, segment.fontSize)) flush()
      }
      members.push(segment)
    }
    flush()
  }

  const rights = new Map<number, number>()
  for (const chains of byBlock.values()) {
    for (const chain of chains) {
      const lane = chains.filter(
        (candidate) =>
          Math.abs(candidate.start - chain.start) <=
          CHAIN_GAP_MAX_EM * Math.max(candidate.fontSize, chain.fontSize)
      )
      // A single line cannot distinguish a tab stop from a column gutter. Preserve the
      // established inline-chain behaviour there; repeated starts provide the evidence for
      // a real multi-line lane boundary.
      if (lane.length < 2) continue
      const laneRight = Math.max(...lane.map((candidate) => candidate.right))
      for (const segment of chain.members) rights.set(segment.index, laneRight)
    }
  }
  return rights
}

export async function rewritePageSegmentsDetailed(
  entry: PageEntry,
  replacements: SegmentReplacement[],
  allSegments: PageSegment[] = [],
  options: RewriteOptions = {}
): Promise<{ bytes: Uint8Array; diagnostics: RewriteDiagnostics }> {
  const coverOnly = options.coverOnly === true
  const anchoredReplacements = coverOnly
    ? replacements
    : reanchorReplacementMarkers(replacements, allSegments, entry.width)
  const lineFill = coverOnly
    ? []
    : lineFillReplacements(anchoredReplacements, allSegments, entry.width)
  const { doc, glyphs, bytes, sampler } = await scrubbedPageDoc(
    entry,
    anchoredReplacements.map((r) => r.segment.rect),
    lineFill.map((r) => r.segment.rect),
    coverOnly
  )
  const page = doc.getPage(0)
  const box = page.getCropBox()
  const rot = normalizeRotation(page.getRotation().angle)
  const visualWidth = rot === 90 || rot === 270 ? box.height : box.width
  // Re-embedding the document's own fonts keeps the typeface across a replacement; the
  // substitution ladder stays as the fallback for missing programs or missing glyphs.
  const sourceDoc = await PDFDocument.load(entry.source.bytes, { ignoreEncryption: true })
  const picker = createFontPicker(doc, extractPageFontFiles(sourceDoc, entry.pageIndex))

  // The line-fill only applies when the surgical path ran (bytes is set): the cover fallback
  // never erased those neighbours, so redrawing them would double the text.
  const surgical = bytes !== null
  const requested = anchoredReplacements.map((replacement) => ({
    ...replacement,
    fixed: replacement.text === replacement.segment.text
  }))
  const toDraw = surgical
    ? [...requested, ...lineFill.map((replacement) => ({ ...replacement, fixed: true }))]
    : requested

  const drawable = toDraw.filter(({ text }) => text.trim().length > 0)
  const groupedText = new Map<string, string>()

  // Pick one font per style for all the text being CHANGED, rather than per segment. The
  // source font is usually a subset carrying only the glyphs the original language needed,
  // so a translated run keeps it or falls back depending on which accents that particular
  // run happens to contain — the same paragraph then renders in two typefaces. Deciding
  // over the whole group's text makes the choice uniform. Unchanged anchors are excluded:
  // their own text is always covered, and they must keep the face the reader already sees.
  const pickedForStyle = new Map<string, PickedFont>()
  for (const { segment, text, fixed } of drawable) {
    if (fixed) continue
    const key = styleFontKey(segment)
    const existing = groupedText.get(key)
    groupedText.set(key, existing === undefined ? text : `${existing}${text}`)
  }
  for (const [key, text] of groupedText) {
    const representative = drawable.find((d) => !d.fixed && styleFontKey(d.segment) === key)
    if (representative) pickedForStyle.set(key, await picker.pick(representative.segment, text))
  }

  const inputs: FitInput[] = []
  for (const { segment, text, fixed } of drawable) {
    const shared = fixed ? undefined : pickedForStyle.get(styleFontKey(segment))
    inputs.push({
      segment,
      text,
      picked: shared ?? (await picker.pick(segment, text)),
      inkRect: visualRectToUser(segment.rect, box, rot),
      flowX: segment.baselineX * visualWidth,
      fixed
    })
  }

  // Where the removed glyphs carry no colour, recover it from the rendered page rather than
  // falling back to a hardcoded near-black. Only rasterize if some segment actually needs it.
  const uncoloured = inputs.filter((input) => needsSampledColor(glyphs, input.inkRect))
  if (uncoloured.length > 0) {
    const inkSampler = sampler ?? (await samplePage(entry))
    if (inkSampler) {
      for (const input of uncoloured) {
        input.sampledColor = inkSampler.ink(input.inkRect)
      }
    }
  }
  const occupancy = bytes && rot === 0 ? await buildOccupancy(bytes) : null
  const context: FitContext = {
    segmentFlowRight: segmentFlowRights(allSegments, visualWidth),
    ...(occupancy
      ? {
          freeSpanRight: occupancy.freeSpanRight,
          nextReplacedStart: nextReplacedStarts(inputs, page),
          contentRight: Math.max(occupancy.contentRight, ...glyphs.map((g) => g.box.x + g.box.w)),
          flowSpanRight: (fromX: number, yLow: number, yHigh: number) =>
            occupancy.freeSpanRight(fromX + box.x, yLow, yHigh) - box.x,
          flowContentRight:
            Math.max(occupancy.contentRight, ...glyphs.map((g) => g.box.x + g.box.w)) - box.x
        }
      : {})
  }
  const fitted = fitSegments(inputs, glyphs, context)
  if (surgical) chainLinePositions(fitted, page)
  for (const f of fitted) {
    drawFitted(page, f)
  }
  const fitDiagnostics = diagnoseSegmentFits(fitted)
  const fallbackSegments = inputs
    .filter(({ segment, picked }) => {
      const sourceName = normalizeFontName(segment.fontName)
      const pickedName = normalizeFontName(picked.font.name)
      return sourceName.length === 0 || sourceName !== pickedName
    })
    .map(({ segment }) => segment.index)

  await preserveCandidateNavigation({
    sourceDoc,
    sourceBytes: entry.source.bytes,
    sourcePageIndex: entry.pageIndex,
    sourceNavigationTrusted: entry.source.navigationTrusted,
    candidateDoc: doc
  })

  return {
    bytes: await doc.save(),
    diagnostics: {
      ...fitDiagnostics,
      fallbackSegments: [...new Set(fallbackSegments)]
    }
  }
}

export async function rewritePageSegments(
  entry: PageEntry,
  replacements: SegmentReplacement[],
  allSegments: PageSegment[] = [],
  options: RewriteOptions = {}
): Promise<Uint8Array> {
  return (await rewritePageSegmentsDetailed(entry, replacements, allSegments, options)).bytes
}
