import { coveredFraction, overlapsAny } from './geometry'
import type { Box } from './geometry'
import type { Segment } from './emit'
import type { TextState } from './text-state'

const GLYPH_OVERLAP = 0.3
// Upper bound on a glyph's advance, in em, when the font's widths are unknown. Real Latin
// glyphs average ~0.5 em; anything under this stays safely inside the estimated box.
const MAX_GLYPH_EM = 1.2

export interface ShowTextOutcome {
  changed: boolean
  unsupported: string | null
}

export function scrubShownText(
  state: TextState,
  rects: Box[],
  bytes: Uint8Array,
  segments: Segment[],
  onGlyphRemoved: (box: Box) => void,
  estimateUnmeasured = false
): ShowTextOutcome {
  const font = state.font
  if (!font) {
    if (!estimateUnmeasured) {
      return { changed: false, unsupported: `unsupported font /${state.fontName}` }
    }
    // A font without usable widths only matters if its text could sit under an edit rect.
    // The origin is exact and the width is bounded above, so an overlap test on the
    // overestimated box is safe: no overlap means this run cannot be the edited text, and
    // it passes through untouched instead of failing the whole page.
    const estimate = bytes.length * state.size * MAX_GLYPH_EM * state.hscale
    const box = state.glyphBox(estimate)
    if (overlapsAny(box, rects)) {
      return { changed: false, unsupported: `unsupported font /${state.fontName}` }
    }
    state.advance(estimate)
    state.cursorUnreliable = true
    return { changed: false, unsupported: null }
  }
  // After an estimated advance the cursor is only trustworthy again once something
  // repositions it absolutely; measuring from a guessed origin could miss an overlap.
  if (state.cursorUnreliable) {
    return { changed: false, unsupported: 'cursor unreliable after unmeasurable text' }
  }
  let changed = false
  let run: number[] = []
  const step = font.bytesPerCode
  for (let i = 0; i + step <= bytes.length; i += step) {
    const code = step === 2 ? (bytes[i] << 8) | bytes[i + 1] : bytes[i]
    const advance = state.glyphAdvance(code)
    const box = state.glyphBox(advance)
    const covered = coveredFraction(box, rects)
    if (covered >= GLYPH_OVERLAP) {
      if (run.length > 0) segments.push({ kind: 'run', bytes: run })
      run = []
      segments.push({ kind: 'adj', value: -state.glyphAdjustment(code) })
      onGlyphRemoved(box)
      changed = true
    } else {
      for (let k = 0; k < step; k++) run.push(bytes[i + k])
    }
    state.advance(advance)
  }
  if (run.length > 0) segments.push({ kind: 'run', bytes: run })
  return { changed, unsupported: null }
}
