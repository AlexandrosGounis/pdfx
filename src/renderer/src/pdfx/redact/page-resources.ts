import { PDFDict, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib'
import type { PDFArray, PDFContext, PDFObject, PDFPage } from 'pdf-lib'
import { intersectionArea } from './geometry'
import type { Box, Matrix } from './geometry'
import { asArray, asDict, asName, asNumber, resolve } from './lookup'
import { tokenizeContent } from './tokens'
import type { XObjectInfo } from './xobjects'

const name = PDFName.of.bind(PDFName)

const HIDDEN_KEYS = ['ActualText', 'Alt', 'E']

function readNumbers(
  context: PDFContext,
  arr: PDFArray | undefined,
  count: number
): number[] | null {
  if (!arr || arr.size() !== count) return null
  const values: number[] = []
  for (let i = 0; i < count; i++) {
    const num = asNumber(context, arr.get(i))
    if (num === undefined) return null
    values.push(num)
  }
  return values
}

export function annotsIntersect(context: PDFContext, page: PDFPage, rects: Box[]): boolean {
  const annots = page.node.Annots()
  if (!annots) return false
  for (let i = 0; i < annots.size(); i++) {
    const annot = asDict(context, annots.get(i))
    const rect = annot ? asArray(context, annot.get(name('Rect'))) : undefined
    const values = rect ? readNumbers(context, rect, 4) : null
    if (!values) return true
    const annotBox: Box = {
      x: Math.min(values[0], values[2]),
      y: Math.min(values[1], values[3]),
      w: Math.abs(values[2] - values[0]),
      h: Math.abs(values[3] - values[1])
    }
    if (rects.some((r) => intersectionArea(annotBox, r) > 1e-6)) return true
  }
  return false
}

export function extGStateSetsFont(context: PDFContext, resources: PDFDict | undefined): boolean {
  const states = resources ? asDict(context, resources.get(name('ExtGState'))) : undefined
  if (!states) return false
  for (const [, value] of states.entries()) {
    const state = asDict(context, value)
    if (state?.get(name('Font'))) return true
  }
  return false
}

export function collectHiddenProps(
  context: PDFContext,
  resources: PDFDict | undefined
): Set<string> {
  const hidden = new Set<string>()
  const props = resources ? asDict(context, resources.get(name('Properties'))) : undefined
  if (!props) return hidden
  for (const [key, value] of props.entries()) {
    const dict = asDict(context, value)
    if (!dict || HIDDEN_KEYS.some((k) => dict.get(name(k)))) hidden.add(key.decodeText())
  }
  return hidden
}

export function stripHiddenProps(context: PDFContext, resources: PDFDict | undefined): void {
  const props = resources ? asDict(context, resources.get(name('Properties'))) : undefined
  if (!props) return
  for (const [, value] of props.entries()) {
    const dict = asDict(context, value)
    if (dict) for (const key of HIDDEN_KEYS) dict.delete(name(key))
  }
}

const TEXT_OPS = new Set(['Tj', 'TJ', "'", '"'])
// How deep to follow references between streams before giving up and reporting unknown.
const MAX_STREAM_DEPTH = 4

/**
 * Whether a stream paints text, following the references that could reach text indirectly:
 * a nested form, a tiling pattern used as a fill colour, or a group installed as an
 * ExtGState soft mask. Undefined means "could not be determined" — callers must treat that
 * as a yes, since the point of the question is whether the form is safe to leave untouched.
 * Shadings (`sh`) and images paint no text and are skipped.
 */
function streamDrawsText(
  context: PDFContext,
  stream: PDFRawStream,
  depth: number
): boolean | undefined {
  if (depth > MAX_STREAM_DEPTH) return undefined
  let decoded: Uint8Array
  try {
    decoded = decodePDFRawStream(stream).decode()
  } catch {
    return undefined
  }
  const tokens = tokenizeContent(decoded)
  if (!tokens) return undefined
  const resources = asDict(context, stream.dict.get(name('Resources')))
  const lookupIn = (category: string, key: string): PDFObject | undefined => {
    const dict = resources ? asDict(context, resources.get(name(category))) : undefined
    return dict ? resolve(context, dict.get(name(key))) : undefined
  }
  let unknown = false
  let pending: string | null = null
  for (const token of tokens) {
    if (token.type === 'name') {
      pending = token.value
      continue
    }
    if (token.type !== 'op') continue
    const named = pending
    pending = null
    if (TEXT_OPS.has(token.value)) return true
    if (token.value === 'Do') {
      const target = named ? lookupIn('XObject', named) : undefined
      if (!(target instanceof PDFRawStream)) {
        unknown = true
        continue
      }
      // Images cannot contain text operators; only forms need following.
      if (asName(context, target.dict.get(name('Subtype'))) !== 'Form') continue
      const nested = streamDrawsText(context, target, depth + 1)
      if (nested === true) return true
      if (nested === undefined) unknown = true
    } else if (token.value === 'scn' || token.value === 'SCN') {
      // Only a name operand means a pattern; numeric operands are a plain colour.
      if (!named) continue
      const pattern = lookupIn('Pattern', named)
      if (!(pattern instanceof PDFRawStream)) {
        // PatternType 2 (shading) resolves to a dict, not a stream, and paints no text.
        if (pattern === undefined) unknown = true
        continue
      }
      const nested = streamDrawsText(context, pattern, depth + 1)
      if (nested === true) return true
      if (nested === undefined) unknown = true
    } else if (token.value === 'gs') {
      const state = named ? lookupIn('ExtGState', named) : undefined
      if (!(state instanceof PDFDict)) {
        if (named) unknown = true
        continue
      }
      // An ExtGState only reaches text through a soft mask's group; alpha, blend mode and
      // line settings paint nothing themselves.
      const smask = asDict(context, state.get(name('SMask')))
      if (!smask) continue
      const group = resolve(context, smask.get(name('G')))
      if (!(group instanceof PDFRawStream)) {
        unknown = true
        continue
      }
      const nested = streamDrawsText(context, group, depth + 1)
      if (nested === true) return true
      if (nested === undefined) unknown = true
    }
  }
  return unknown ? undefined : false
}

const formDrawsText = (context: PDFContext, stream: PDFRawStream): boolean | undefined =>
  streamDrawsText(context, stream, 0)

export function parseXObjects(
  context: PDFContext,
  resources: PDFDict | undefined
): Map<string, XObjectInfo> {
  const xobjects = new Map<string, XObjectInfo>()
  if (!resources) return xobjects
  const dict = asDict(context, resources.get(name('XObject')))
  if (!dict) return xobjects
  for (const [key, value] of dict.entries()) {
    const obj = resolve(context, value)
    const stream = obj instanceof PDFRawStream ? obj : undefined
    const subtype = stream ? asName(context, stream.dict.get(name('Subtype'))) : undefined
    if (subtype === 'Image') {
      xobjects.set(key.decodeText(), { kind: 'image' })
    } else if (subtype === 'Form' && stream) {
      const bbox = readNumbers(context, asArray(context, stream.dict.get(name('BBox'))), 4)
      const matrix = readNumbers(context, asArray(context, stream.dict.get(name('Matrix'))), 6)
      xobjects.set(
        key.decodeText(),
        bbox
          ? {
              kind: 'form',
              bbox: [bbox[0], bbox[1], bbox[2], bbox[3]],
              matrix: matrix ? (matrix as Matrix) : undefined,
              drawsText: formDrawsText(context, stream)
            }
          : { kind: 'other' }
      )
    } else {
      xobjects.set(key.decodeText(), { kind: 'other' })
    }
  }
  return xobjects
}
