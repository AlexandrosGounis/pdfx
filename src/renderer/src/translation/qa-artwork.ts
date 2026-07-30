import type { MarkRect } from '../edit/types'
import { openPdf } from '../pdfx/source'

export const ARTWORK_DPI = 144
export const ARTWORK_MASK_BLEED_PX = 2

// Calibrated on the synthetic translation corpus. A per-channel delta below 12 is raster
// antialiasing noise; either 0.2% changed pixels or a mean delta of 0.5 outside text is advisory.
export const ARTWORK_PIXEL_DELTA = 12
export const ARTWORK_CHANGED_PIXEL_RATIO_WARNING = 0.002
export const ARTWORK_MEAN_RGB_DELTA_WARNING = 0.5

export interface ArtworkMetrics {
  changedPixelRatio: number
  meanRgbDelta: number
  warning: boolean
  crop?: MarkRect
}

export interface ArtworkComparisonInput {
  sourceBytes: Uint8Array
  sourcePageIndex: number
  candidateBytes: Uint8Array
  candidatePageIndex: number
  sourceTextRects: readonly MarkRect[]
  candidateTextRects: readonly MarkRect[]
}

export type RenderedInkColor = [number, number, number]

interface RenderedPage {
  width: number
  height: number
  pixels: Uint8ClampedArray
}

async function renderPage(bytes: Uint8Array, pageIndex: number): Promise<RenderedPage> {
  const pdf = await openPdf(Uint8Array.from(bytes))
  try {
    const page = await pdf.getPage(pageIndex + 1)
    const viewport = page.getViewport({ scale: ARTWORK_DPI / 72 })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.ceil(viewport.width))
    canvas.height = Math.max(1, Math.ceil(viewport.height))
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('Canvas 2D context unavailable for artwork QA')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    await page.render({ canvas, viewport, intent: 'print' }).promise
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    return { width: canvas.width, height: canvas.height, pixels: Uint8ClampedArray.from(pixels) }
  } finally {
    await pdf.destroy().catch(() => undefined)
  }
}

const channelMedian = (values: number[]): number => {
  values.sort((left, right) => left - right)
  return values[Math.floor(values.length / 2)] ?? 255
}

export async function measureRenderedInkColor(
  bytes: Uint8Array,
  pageIndex: number,
  rect: MarkRect
): Promise<RenderedInkColor | null> {
  const rendered = await renderPage(bytes, pageIndex)
  const left = Math.max(0, Math.floor(rect.x * rendered.width))
  const top = Math.max(0, Math.floor(rect.y * rendered.height))
  const right = Math.min(rendered.width, Math.ceil((rect.x + rect.w) * rendered.width))
  const bottom = Math.min(rendered.height, Math.ceil((rect.y + rect.h) * rendered.height))
  const reds: number[] = []
  const greens: number[] = []
  const blues: number[] = []
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      if (x !== left && x !== right - 1 && y !== top && y !== bottom - 1) continue
      const offset = (y * rendered.width + x) * 4
      reds.push(rendered.pixels[offset])
      greens.push(rendered.pixels[offset + 1])
      blues.push(rendered.pixels[offset + 2])
    }
  }
  const background = [channelMedian(reds), channelMedian(greens), channelMedian(blues)]
  const ink = [0, 0, 0]
  let samples = 0
  for (let y = top + 1; y < bottom - 1; y++) {
    for (let x = left + 1; x < right - 1; x++) {
      const offset = (y * rendered.width + x) * 4
      const delta = Math.max(
        Math.abs(rendered.pixels[offset] - background[0]),
        Math.abs(rendered.pixels[offset + 1] - background[1]),
        Math.abs(rendered.pixels[offset + 2] - background[2])
      )
      if (delta < ARTWORK_PIXEL_DELTA) continue
      ink[0] += rendered.pixels[offset]
      ink[1] += rendered.pixels[offset + 1]
      ink[2] += rendered.pixels[offset + 2]
      samples++
    }
  }
  return samples === 0 ? null : [ink[0] / samples, ink[1] / samples, ink[2] / samples]
}

function maskTextRects(width: number, height: number, rects: readonly MarkRect[]): Uint8Array {
  const mask = new Uint8Array(width * height)
  for (const rect of rects) {
    const left = Math.max(0, Math.floor(rect.x * width) - ARTWORK_MASK_BLEED_PX)
    const top = Math.max(0, Math.floor(rect.y * height) - ARTWORK_MASK_BLEED_PX)
    const right = Math.min(width, Math.ceil((rect.x + rect.w) * width) + ARTWORK_MASK_BLEED_PX)
    const bottom = Math.min(height, Math.ceil((rect.y + rect.h) * height) + ARTWORK_MASK_BLEED_PX)
    for (let y = top; y < bottom; y++) {
      mask.fill(1, y * width + left, y * width + right)
    }
  }
  return mask
}

export async function comparePageArtwork(input: ArtworkComparisonInput): Promise<ArtworkMetrics> {
  const [source, candidate] = await Promise.all([
    renderPage(input.sourceBytes, input.sourcePageIndex),
    renderPage(input.candidateBytes, input.candidatePageIndex)
  ])
  if (source.width !== candidate.width || source.height !== candidate.height) {
    return {
      changedPixelRatio: 1,
      meanRgbDelta: 255,
      warning: true,
      crop: { x: 0, y: 0, w: 1, h: 1 }
    }
  }

  const mask = maskTextRects(source.width, source.height, [
    ...input.sourceTextRects,
    ...input.candidateTextRects
  ])
  let comparedPixels = 0
  let changedPixels = 0
  let totalDelta = 0
  let minX = source.width
  let minY = source.height
  let maxX = -1
  let maxY = -1
  for (let pixel = 0; pixel < mask.length; pixel++) {
    if (mask[pixel] !== 0) continue
    comparedPixels++
    const offset = pixel * 4
    const red = Math.abs(source.pixels[offset] - candidate.pixels[offset])
    const green = Math.abs(source.pixels[offset + 1] - candidate.pixels[offset + 1])
    const blue = Math.abs(source.pixels[offset + 2] - candidate.pixels[offset + 2])
    const maximum = Math.max(red, green, blue)
    totalDelta += (red + green + blue) / 3
    if (maximum < ARTWORK_PIXEL_DELTA) continue
    changedPixels++
    const x = pixel % source.width
    const y = Math.floor(pixel / source.width)
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    maxX = Math.max(maxX, x)
    maxY = Math.max(maxY, y)
  }

  const changedPixelRatio = comparedPixels === 0 ? 0 : changedPixels / comparedPixels
  const meanRgbDelta = comparedPixels === 0 ? 0 : totalDelta / comparedPixels
  const warning =
    changedPixelRatio > ARTWORK_CHANGED_PIXEL_RATIO_WARNING ||
    meanRgbDelta > ARTWORK_MEAN_RGB_DELTA_WARNING
  const crop =
    maxX < 0
      ? undefined
      : {
          x: minX / source.width,
          y: minY / source.height,
          w: (maxX - minX + 1) / source.width,
          h: (maxY - minY + 1) / source.height
        }

  return { changedPixelRatio, meanRgbDelta, warning, crop }
}
