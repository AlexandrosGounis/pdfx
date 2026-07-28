import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { Box } from './redact/geometry'
import type { FillColor } from './redact/text-state'

const RENDER_SCALE = 2
// Ceiling on the analysis raster. A 5000pt page at scale 2 would otherwise allocate a
// 10000x10000 canvas (~400 MB of RGBA) purely to read a few colours.
const MAX_RASTER_PIXELS = 4_000_000
// Upper bound on pixels examined per region; larger areas are read on a stride instead.
const MAX_REGION_SAMPLES = 20_000
// How far outside a segment box to look for the page background, in points.
const RING_PTS = 4
// How far a pixel must sit from the local background, in normalized RGB distance,
// before it counts as ink rather than as part of the background.
const INK_DISTANCE = 0.16
// Channel width of a colour bucket when looking for the modal colour, 0..255.
const BUCKET = 12
// Values this close to an extreme snap to it, so a nominally white page is covered with
// pure white rather than the 0.99 that averaging scanner noise would produce.
const SNAP = 3 / 255
// Minimum WCAG contrast ratio between the sampled background and the sampled ink. Below
// this the sample is not trustworthy enough to risk illegible output.
const MIN_CONTRAST = 3
// Below this many pixels the side strips are too thin to be representative, so the strips
// above and below the box are used instead.
const MIN_SIDE_SAMPLES = 8

export interface PageSampler {
  /** Modal colour of the page just outside `rect`, or null if nothing reliable was found. */
  background(rect: Box): FillColor | null
  /** Modal colour of the pixels inside `rect` that stand out from the background. */
  ink(rect: Box): FillColor | null
}

type Rgb = [number, number, number]

const BLACK: FillColor = [0, 0, 0]
const WHITE: FillColor = [1, 1, 1]

const snap = (v: number): number => (v <= SNAP ? 0 : v >= 1 - SNAP ? 1 : v)

function modal(samples: Rgb[]): FillColor | null {
  if (samples.length === 0) return null
  const buckets = new Map<string, { r: number; g: number; b: number; count: number }>()
  for (const [r, g, b] of samples) {
    const key = `${Math.round(r / BUCKET)},${Math.round(g / BUCKET)},${Math.round(b / BUCKET)}`
    const entry = buckets.get(key)
    if (entry) {
      entry.r += r
      entry.g += g
      entry.b += b
      entry.count++
    } else {
      buckets.set(key, { r, g, b, count: 1 })
    }
  }
  let best: { r: number; g: number; b: number; count: number } | null = null
  for (const entry of buckets.values()) {
    if (!best || entry.count > best.count) best = entry
  }
  if (!best) return null
  // Average within the winning bucket so the result is not quantized to the bucket centre.
  return [
    snap(best.r / best.count / 255),
    snap(best.g / best.count / 255),
    snap(best.b / best.count / 255)
  ]
}

const distance = (a: FillColor, b: Rgb): number =>
  Math.hypot(a[0] - b[0] / 255, a[1] - b[1] / 255, a[2] - b[2] / 255)

const channelLuminance = (c: number): number =>
  c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4

const relativeLuminance = (c: FillColor): number =>
  0.2126 * channelLuminance(c[0]) + 0.7152 * channelLuminance(c[1]) + 0.0722 * channelLuminance(c[2])

export function contrastRatio(a: FillColor, b: FillColor): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/**
 * Samples colours from a page as the reader sees it. Takes the already-open document rather
 * than bytes: re-parsing would cost a full document load per page, and a pdf-lib copy of the
 * page would drop /OCProperties from the catalog, rendering layers the reader has hidden.
 */
export async function buildSampler(
  pdf: PDFDocumentProxy,
  pageNumber: number
): Promise<PageSampler | null> {
  try {
    const page = await pdf.getPage(pageNumber)
    const full = page.getViewport({ scale: RENDER_SCALE })
    const overshoot = (full.width * full.height) / MAX_RASTER_PIXELS
    const scale = overshoot > 1 ? RENDER_SCALE / Math.sqrt(overshoot) : RENDER_SCALE
    const viewport = page.getViewport({ scale })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    // A PDF page is opaque white unless it paints otherwise; the canvas starts transparent.
    // The opaque fill doubles as proof of rendering: see `at`.
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    // 'print' intent renders synchronously; the default display intent drives itself with
    // requestAnimationFrame, which never fires while the window is in the background — that
    // would hang translation for anyone who switches away while the assistant works. (An
    // OffscreenCanvas does not avoid this in pdf.js 5.7; it stalls the same way.) pdf.js
    // requires the optional-content config to be fetched with the same intent, so this samples
    // print visibility: a layer marked view-only/print-only is the one case where the sampled
    // colours can differ from what is on screen.
    const optionalContentConfigPromise = pdf.getOptionalContentConfig({ intent: 'print' })
    await page.render({ canvas, viewport, intent: 'print', optionalContentConfigPromise }).promise
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height)

    const at = (col: number, row: number): Rgb | null => {
      if (col < 0 || col >= width || row < 0 || row >= height) return null
      const i = (row * width + col) * 4
      // The canvas was pre-filled opaque; a transparent pixel means the raster was never
      // written (an allocation the browser silently refused), so the data is not real.
      if (data[i + 3] !== 255) return null
      return [data[i], data[i + 1], data[i + 2]]
    }

    // convertToViewportPoint carries the crop box offset and the page rotation, so user-space
    // rects map correctly on rotated pages without repeating that arithmetic here.
    const toPixels = (rect: Box): { left: number; right: number; top: number; bottom: number } => {
      const [ax, ay] = viewport.convertToViewportPoint(rect.x, rect.y)
      const [bx, by] = viewport.convertToViewportPoint(rect.x + rect.w, rect.y + rect.h)
      return {
        left: Math.floor(Math.min(ax, bx)),
        right: Math.ceil(Math.max(ax, bx)),
        top: Math.floor(Math.min(ay, by)),
        bottom: Math.ceil(Math.max(ay, by))
      }
    }

    // Stride so a huge region costs the same as a small one; colour statistics do not need
    // every pixel, and a region can be the whole page.
    const strideFor = (cols: number, rows: number): number =>
      Math.max(1, Math.ceil(Math.sqrt(Math.max(1, cols * rows) / MAX_REGION_SAMPLES)))

    const strip = (
      colFrom: number,
      colTo: number,
      rowFrom: number,
      rowTo: number,
      step: number
    ): Rgb[] => {
      const samples: Rgb[] = []
      for (let col = colFrom; col < colTo; col += step) {
        for (let row = rowFrom; row < rowTo; row += step) {
          const pixel = at(col, row)
          if (pixel) samples.push(pixel)
        }
      }
      return samples
    }

    const cache = new Map<string, FillColor | null>()

    const backgroundOf = (rect: Box): FillColor | null => {
      const key = `${rect.x},${rect.y},${rect.w},${rect.h}`
      if (cache.has(key)) return cache.get(key) ?? null
      const { left, right, top, bottom } = toPixels(rect)
      const pad = Math.max(1, Math.round(RING_PTS * scale))
      const step = strideFor(right - left + 2 * pad, bottom - top + 2 * pad)
      // Left and right strips share the band the text sits on. Strips above and below usually
      // belong to the neighbouring lines, so they only get a vote when the sides are empty.
      const sides = [
        ...strip(left - pad, left, top, bottom, step),
        ...strip(right, right + pad, top, bottom, step)
      ]
      const ends = [
        ...strip(left - pad, right + pad, top - pad, top, step),
        ...strip(left - pad, right + pad, bottom, bottom + pad, step)
      ]
      // The sides win outright when there are enough of them. On a coloured band or a striped
      // table row they hold the colour actually behind the text, while the strips above and
      // below belong to the neighbouring rows and would vote for the wrong band.
      const result = (sides.length >= MIN_SIDE_SAMPLES ? modal(sides) : null) ?? modal(ends)
      cache.set(key, result)
      return result
    }

    return {
      background: backgroundOf,
      ink: (rect) => {
        const background = backgroundOf(rect)
        if (!background) return null
        // Whatever else happens, the replacement has to be readable on the colour we are about
        // to paint behind it. Black or white, whichever stands out more, is the honest floor.
        const legible: FillColor =
          contrastRatio(background, BLACK) >= contrastRatio(background, WHITE) ? BLACK : WHITE
        const { left, right, top, bottom } = toPixels(rect)
        const inside = strip(left, right, top, bottom, strideFor(right - left, bottom - top))
        if (inside.length === 0) return legible
        const foreground = inside.filter((p) => distance(background, p) > INK_DISTANCE)
        if (foreground.length === 0) return legible
        // Anti-aliased edges sit between ink and background; keep the half furthest from the
        // background so the result is the glyph body rather than its fringe. Distances are
        // computed once rather than inside the comparator.
        const ranked = foreground
          .map((p) => ({ p, d: distance(background, p) }))
          .sort((a, b) => b.d - a.d)
          .slice(0, Math.max(1, Math.ceil(foreground.length / 2)))
          .map((e) => e.p)
        const color = modal(ranked)
        // A sample that would leave the text unreadable against the colour behind it is worse
        // than no sample at all — that is how you get black text on a black box.
        if (!color || contrastRatio(background, color) < MIN_CONTRAST) return legible
        return color
      }
    }
  } catch {
    return null
  }
}
