import { tokenizeContent, INLINE_IMAGE_OP } from './tokens'
import { intersectionArea } from './geometry'
import type { Box, Matrix } from './geometry'
import type { FontWidths } from './fonts'
import { OperandCollector, operandFromToken, operandNumbers } from './operands'
import type { Segment } from './emit'
import { formatNumber, segmentsToTj, spliceEdits } from './emit'
import type { Edit } from './emit'
import { TextState } from './text-state'
import type { FillColor } from './text-state'
import { applyStateOp } from './state-ops'
import { scrubShownText } from './show-text'
import type { ShowTextOutcome } from './show-text'
import { MarkedContentTracker } from './marked-content'
import { formOverlapsRedaction, inlineImageFailure, xobjectFailure } from './xobjects'
import type { XObjectInfo } from './xobjects'

export interface RemovedGlyphInfo {
  box: Box
  color: FillColor | null
  capHeightPts: number | null
  /** Drawn with text render mode 3, i.e. invisible: an OCR layer over a scanned image. */
  invisible: boolean
}

export interface ScrubOptions {
  fonts: Map<string, FontWidths | null>
  xobjects: Map<string, XObjectInfo>
  hiddenProps: Set<string>
  rects: Box[]
  onRemovedGlyph?: (glyph: RemovedGlyphInfo) => void
  /** Keep artwork that merely sits under the rects. Safe only for callers that repaint the
   *  text themselves rather than redacting what is underneath — see xobjectFailure. */
  allowUnderlyingXObjects?: boolean
  /** Let text in an unmeasurable font pass through when its estimated box misses the rects.
   *  Repaint only: the estimate's width bound is a heuristic, and redaction must never bet
   *  the permanence of a removal on a heuristic — an exotic font (Type3 with wide glyph
   *  procedures) could exceed it and leave extractable text under the drawn box. */
  estimateUnmeasuredText?: boolean
  initialCtm?: Matrix
  scrubFormXObject?: (
    name: string,
    ctm: Matrix,
    onRemovedGlyph: (glyph: RemovedGlyphInfo) => void
  ) => { ok: true; replacementName: string | null } | { ok: false; reason: string }
}

export type ScrubResult =
  | { ok: true; content: Uint8Array; removed: number }
  | { ok: false; reason: string }

const failure = (reason: string): ScrubResult => ({ ok: false, reason })

export function scrubContent(data: Uint8Array, opts: ScrubOptions): ScrubResult {
  const tokens = tokenizeContent(data)
  if (!tokens) return failure('unparseable content stream')

  const state = new TextState()
  if (opts.initialCtm) state.ctm = opts.initialCtm
  const collector = new OperandCollector()
  const marked = new MarkedContentTracker(opts.hiddenProps)
  const edits: Edit[] = []
  let removed = 0
  // Paint-order bookkeeping: which rects have already lost glyphs. Anything drawn after that
  // sits on top of the text rather than under it — see isUnderlying in xobjects.ts.
  const paintedOver: boolean[] = opts.rects.map(() => false)
  const recordRemoved = (glyph: RemovedGlyphInfo): void => {
    removed++
    for (const [i, rect] of opts.rects.entries()) {
      if (intersectionArea(glyph.box, rect) > 1e-6) paintedOver[i] = true
    }
    marked.markDirty()
    opts.onRemovedGlyph?.(glyph)
  }
  const onGlyphRemoved = (box: Box): void => {
    recordRemoved({
      box,
      color: state.fillColor,
      capHeightPts: state.font?.capHeight
        ? (state.font.capHeight / 1000) * state.size * state.verticalScale()
        : null,
      invisible: state.renderMode === 3
    })
  }
  const show = (bytes: Uint8Array, segments: Segment[]): ShowTextOutcome =>
    scrubShownText(
      state,
      opts.rects,
      bytes,
      segments,
      onGlyphRemoved,
      opts.estimateUnmeasuredText === true
    )

  for (const token of tokens) {
    if (token.type === 'arr-open' || token.type === 'dict-open') {
      collector.openGroup(token.type === 'arr-open' ? 'arr' : 'dict', token.start)
      continue
    }
    if (token.type === 'arr-close' || token.type === 'dict-close') {
      const type = token.type === 'arr-close' ? 'arr' : 'dict'
      if (!collector.closeGroup(type, token.end)) return failure('unbalanced grouping')
      continue
    }
    if (token.type !== 'op') {
      const operand = operandFromToken(token)
      if (operand) collector.push(operand)
      continue
    }

    const op = token.value
    const operands = collector.take()
    const start = operands.length > 0 ? operands[0].start : token.start
    const end = token.end

    if (applyStateOp(state, op, operands)) continue

    if (op === 'Tf' && operands.length === 2) {
      const [nameOp, sizeOp] = operands
      if (nameOp.kind === 'name' && sizeOp.kind === 'num') {
        state.setFont(opts.fonts.get(nameOp.value), nameOp.value, sizeOp.value)
      }
    } else if (op === 'Tj' && operands.length === 1 && operands[0].kind === 'str') {
      const segments: Segment[] = []
      const outcome = show(operands[0].bytes, segments)
      if (outcome.unsupported) return failure(outcome.unsupported)
      if (outcome.changed) edits.push({ start, end, text: segmentsToTj(segments) })
    } else if (op === "'" && operands.length === 1 && operands[0].kind === 'str') {
      state.nextLine()
      const segments: Segment[] = []
      const outcome = show(operands[0].bytes, segments)
      if (outcome.unsupported) return failure(outcome.unsupported)
      if (outcome.changed) edits.push({ start, end, text: `T* ${segmentsToTj(segments)}` })
    } else if (op === '"' && operands.length === 3 && operands[2].kind === 'str') {
      const [wordSpace, charSpace] = operandNumbers(operands.slice(0, 2))
      if (Number.isNaN(wordSpace) || Number.isNaN(charSpace)) {
        return failure('malformed " operator')
      }
      state.wordSpace = wordSpace
      state.charSpace = charSpace
      state.nextLine()
      const segments: Segment[] = []
      const outcome = show(operands[2].bytes, segments)
      if (outcome.unsupported) return failure(outcome.unsupported)
      if (outcome.changed) {
        const prefix = `${formatNumber(wordSpace)} Tw ${formatNumber(charSpace)} Tc T*`
        edits.push({ start, end, text: `${prefix} ${segmentsToTj(segments)}` })
      }
    } else if (op === 'TJ' && operands.length === 1 && operands[0].kind === 'arr') {
      const segments: Segment[] = []
      let changed = false
      for (const item of operands[0].items) {
        if (item.kind === 'num') {
          state.kern(item.value)
          segments.push({ kind: 'adj', value: item.value })
        } else {
          const outcome = show(item.bytes, segments)
          if (outcome.unsupported) return failure(outcome.unsupported)
          if (outcome.changed) changed = true
        }
      }
      if (changed) edits.push({ start, end, text: segmentsToTj(segments) })
    } else if (op === 'Do' && operands.length === 1 && operands[0].kind === 'name') {
      const xobjectName = operands[0].value
      const info = opts.xobjects.get(xobjectName)
      const problem = xobjectFailure(
        info,
        xobjectName,
        state.ctm,
        opts.rects,
        opts.allowUnderlyingXObjects,
        paintedOver
      )
      if (
        problem &&
        opts.allowUnderlyingXObjects &&
        opts.scrubFormXObject &&
        formOverlapsRedaction(info, state.ctm, opts.rects)
      ) {
        const nested = opts.scrubFormXObject(xobjectName, state.ctm, recordRemoved)
        if (!nested.ok) return failure(nested.reason)
        if (nested.replacementName) {
          edits.push({ start, end, text: `/${nested.replacementName} Do` })
        }
      } else if (problem) {
        return failure(problem)
      }
    } else if (op === INLINE_IMAGE_OP) {
      const problem = inlineImageFailure(
        state.ctm,
        opts.rects,
        opts.allowUnderlyingXObjects,
        paintedOver
      )
      if (problem) return failure(problem)
    } else if (op === 'BMC') {
      marked.beginPlain(start, end)
    } else if (op === 'BDC') {
      marked.begin(operands, start, end)
    } else if (op === 'EMC') {
      const problem = marked.end(edits)
      if (problem) return failure(problem)
    } else if (op === 'Tj' || op === "'" || op === '"' || op === 'TJ' || op === 'Do') {
      return failure(`malformed ${op} operator`)
    }
  }

  if (!collector.balanced) return failure('unbalanced grouping')
  const unclosed = marked.finish(edits)
  if (unclosed) return failure(unclosed)
  const content = spliceEdits(data, edits)
  if (!content) return failure('overlapping edits')
  return { ok: true, content, removed }
}
