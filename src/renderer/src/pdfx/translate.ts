import { PDFDocument, PDFNumber, PDFOperator, PDFOperatorNames, degrees, rgb } from 'pdf-lib'
import type { PDFPage } from 'pdf-lib'
import type { Mark, MarkRect } from '../edit/types'
import type { PageEntry } from '../types'
import type { PageSegment } from '../ai/page-segments'
import { buildRedactedSourcePage } from './redact'
import type { RemovedGlyphInfo } from './redact/scrub'
import { normalizeRotation, visualPointToUser, visualRectToUser } from './redact/geometry'
import { createFontPicker } from './translate-fonts'
import { fitSegments, needsSampledColor } from './translate-fit'
import type { FitContext, FitInput, FittedSegment } from './translate-fit'
import { buildOccupancy } from './translate-occupancy'
import { buildSampler } from './translate-sample'
import type { PageSampler } from './translate-sample'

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
  coverOnly: boolean
): Promise<ScrubbedPage> {
  if (!coverOnly) {
    const glyphs: RemovedGlyphInfo[] = []
    const marks: Mark[] = [{ id: crypto.randomUUID(), kind: 'redact', color: 'black', rects }]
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
  const position = visualPointToUser(fitted.segment.baselineX, fitted.segment.baselineY, box, rot)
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

export async function rewritePageSegments(
  entry: PageEntry,
  replacements: SegmentReplacement[],
  allSegments: PageSegment[] = [],
  options: RewriteOptions = {}
): Promise<Uint8Array> {
  const { doc, glyphs, bytes, sampler } = await scrubbedPageDoc(
    entry,
    replacements.map((r) => r.segment.rect),
    options.coverOnly === true
  )
  const page = doc.getPage(0)
  const box = page.getCropBox()
  const rot = normalizeRotation(page.getRotation().angle)
  const picker = createFontPicker(doc)

  const inputs: FitInput[] = []
  for (const { segment, text } of replacements) {
    if (text.trim().length === 0) continue
    inputs.push({
      segment,
      text,
      picked: await picker.pick(segment, text),
      inkRect: visualRectToUser(segment.rect, box, rot)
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
  const lineSegmentCount = new Map<number, number>()
  for (const segment of allSegments) {
    lineSegmentCount.set(segment.line, (lineSegmentCount.get(segment.line) ?? 0) + 1)
  }
  const occupancy = bytes && rot === 0 ? await buildOccupancy(bytes) : null
  const context: FitContext = {
    lineSegmentCount,
    ...(occupancy
      ? {
          freeSpanRight: occupancy.freeSpanRight,
          nextReplacedStart: nextReplacedStarts(inputs, page),
          contentRight: Math.max(occupancy.contentRight, ...glyphs.map((g) => g.box.x + g.box.w))
        }
      : {})
  }
  for (const fitted of fitSegments(inputs, glyphs, context)) {
    drawFitted(page, fitted)
  }
  return doc.save()
}
