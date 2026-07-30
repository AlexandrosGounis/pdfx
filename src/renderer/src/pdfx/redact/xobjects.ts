import { IDENTITY, intersectionArea, multiply, overlapsAny, quadBounds } from './geometry'
import type { Box, Matrix } from './geometry'

export interface XObjectInfo {
  kind: 'image' | 'form' | 'other'
  bbox?: [number, number, number, number]
  matrix?: Matrix
  /** Whether a form XObject paints text of its own. Undefined when it could not be determined. */
  drawsText?: boolean
}

function deviceBounds(info: XObjectInfo, ctm: Matrix): Box | null {
  if (info.kind === 'image') return quadBounds(ctm, 0, 0, 1, 1)
  if (info.kind === 'form' && info.bbox) {
    const placed = multiply(info.matrix ?? IDENTITY, ctm)
    return quadBounds(placed, info.bbox[0], info.bbox[1], info.bbox[2], info.bbox[3])
  }
  return null
}

/**
 * True when the object itself is the kind that may be left in place. Redaction must remove
 * everything under the rect, so it never qualifies. Translation only deletes glyph bytes and
 * repaints text, so artwork must survive — it is precisely the page background this caller is
 * trying to preserve. A form that draws its own text stays fatal: those glyphs live in a stream
 * the scrubber never descends into, so keeping the form would leave the original text visible
 * beneath the replacement.
 */
const mayRemain = (info: XObjectInfo): boolean =>
  info.kind === 'image' || (info.kind === 'form' && info.drawsText === false)

export function xobjectFailure(
  info: XObjectInfo | undefined,
  name: string,
  ctm: Matrix,
  rects: Box[],
  allowUnderlying = false,
  /** Which rects have already had glyphs removed at this point in the paint order. */
  paintedOver: boolean[] = []
): string | null {
  if (!info) return `unknown xobject /${name}`
  const device = deviceBounds(info, ctm)
  if (!device) return `xobject /${name} has no usable bbox`
  if (!overlapsAny(device, rects)) return null
  if (allowUnderlying && mayRemain(info) && isUnderlying(device, rects, paintedOver)) return null
  return `${info.kind} xobject overlaps redaction`
}

export function formOverlapsRedaction(
  info: XObjectInfo | undefined,
  ctm: Matrix,
  rects: Box[]
): boolean {
  if (info?.kind !== 'form') return false
  const device = deviceBounds(info, ctm)
  return !!device && overlapsAny(device, rects)
}

/**
 * Content streams are walked in paint order, so an object reached before any glyph was removed
 * from the rects it covers is genuinely beneath the text. One reached afterwards is painted OVER
 * it — a correction sticker, a scrim, a pasted-over figure — and must not be kept, or the
 * repainted text would surface on top of something the author deliberately hid.
 */
function isUnderlying(device: Box, rects: Box[], paintedOver: boolean[]): boolean {
  for (const [i, rect] of rects.entries()) {
    if (intersectionArea(device, rect) > 1e-6 && paintedOver[i]) return false
  }
  return true
}

export function inlineImageFailure(
  ctm: Matrix,
  rects: Box[],
  allowUnderlying = false,
  paintedOver: boolean[] = []
): string | null {
  const device = quadBounds(ctm, 0, 0, 1, 1)
  if (!overlapsAny(device, rects)) return null
  if (allowUnderlying && isUnderlying(device, rects, paintedOver)) return null
  return 'inline image overlaps redaction'
}
