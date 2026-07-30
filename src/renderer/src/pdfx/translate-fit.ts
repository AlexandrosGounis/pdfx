import type { PDFFont } from 'pdf-lib'
import type { PageSegment } from '../ai/page-segments'
import type { RemovedGlyphInfo } from './redact/scrub'
import type { Box } from './redact/geometry'
import type { FillColor } from './redact/text-state'
import type { PickedFont } from './translate-fonts'
import { rewrapMembers, SIZE_SEARCH_STEPS } from './translate-wrap'
import type { WrappedMember } from './translate-wrap'
import { normalizeFontName } from './source-fonts'

export const MIN_LEGIBLE_RATIO = 0.6
export const MIN_CONDENSE = 0.85
const FALLBACK_GLYPH_WIDTH = 0.55
const FIT_EPSILON = 1e-7
const DEFAULT_TEXT: FillColor = [0.075, 0.075, 0.086]

export interface FitInput {
  segment: PageSegment
  text: string
  picked: PickedFont
  inkRect: Box
  /** Crop-relative x in the page's visual horizontal axis, in points. */
  flowX: number
  /** Fixed inline content stays on its line and is never rewrapped or condensed. */
  fixed: boolean
  /** Colour sampled from the rendered page, used when the content stream yields none. */
  sampledColor?: FillColor | null
}

export interface FittedSegment {
  segment: PageSegment
  text: string
  font: PDFFont
  size: number
  scale: number
  /** Bounds viewer-side metric variance for non-embedded Standard 14 substitutions. */
  widthSafety: number
  color: FillColor
  /** Normalized visual x to draw at instead of the segment's original baselineX. */
  visualX?: number
}

export interface SegmentFitDiagnostics {
  minimumScale: number
  unresolvedSegments: number[]
}

/**
 * A horizontal scale below the provider-facing legibility budget means fitting exhausted the
 * supported rewrite envelope. Keep producing bytes for QA, but report the segment as unresolved
 * so the candidate boundary can fail closed.
 */
export function diagnoseSegmentFits(fitted: readonly FittedSegment[]): SegmentFitDiagnostics {
  const minimumScale =
    fitted.length === 0
      ? 1
      : Math.min(...fitted.map(({ scale }) => (Number.isFinite(scale) ? scale : 0)))
  const unresolvedSegments = fitted
    .filter(
      ({ size, scale }) =>
        !Number.isFinite(size) ||
        !Number.isFinite(scale) ||
        size <= 0 ||
        scale < MIN_CONDENSE - FIT_EPSILON
    )
    .map(({ segment }) => segment.index)

  return { minimumScale, unresolvedSegments: [...new Set(unresolvedSegments)] }
}

export function safeWidth(font: PDFFont, text: string, size: number): number {
  try {
    return font.widthOfTextAtSize(text, size)
  } catch {
    return text.length * size * FALLBACK_GLYPH_WIDTH
  }
}

const fittedWidth = (input: FitInput, text: string, size: number): number =>
  safeWidth(input.picked.font, text, size) * input.picked.widthSafety

const inRect = (glyph: RemovedGlyphInfo, rect: Box): boolean => {
  const cx = glyph.box.x + glyph.box.w / 2
  const cy = glyph.box.y + glyph.box.h / 2
  return cx >= rect.x && cx <= rect.x + rect.w && cy >= rect.y && cy <= rect.y + rect.h
}

interface SegmentInk {
  widthPts: number | null
  capHeightPts: number | null
  color: FillColor
  x1: number | null
  x2: number | null
  y1: number | null
  y2: number | null
}

const EMPTY_INK: SegmentInk = {
  widthPts: null,
  capHeightPts: null,
  color: DEFAULT_TEXT,
  x1: null,
  x2: null,
  y1: null,
  y2: null
}

/**
 * True when the removed glyphs cannot tell us what colour to repaint in — either none were
 * removed (the cover path) or none of them carried a fill colour. Callers use this to decide
 * whether sampling the rendered page is worth the rasterize.
 */
export function needsSampledColor(glyphs: RemovedGlyphInfo[], rect: Box): boolean {
  const inside = glyphs.filter((g) => inRect(g, rect))
  return inside.length === 0 || inside.every((g) => g.color === null)
}

function segmentInk(glyphs: RemovedGlyphInfo[], rect: Box, sampled?: FillColor | null): SegmentInk {
  const fallback = sampled ?? DEFAULT_TEXT
  const inside = glyphs.filter((g) => inRect(g, rect))
  if (inside.length === 0) return { ...EMPTY_INK, color: fallback }
  const x1 = Math.min(...inside.map((g) => g.box.x))
  const x2 = Math.max(...inside.map((g) => g.box.x + g.box.w))
  const y1 = Math.min(...inside.map((g) => g.box.y))
  const y2 = Math.max(...inside.map((g) => g.box.y + g.box.h))
  const caps = inside.map((g) => g.capHeightPts).filter((c): c is number => c !== null)
  const counts = new Map<string, { color: FillColor; count: number }>()
  for (const glyph of inside) {
    const color = glyph.color ?? fallback
    const key = color.map((c) => c.toFixed(2)).join(',')
    const entry = counts.get(key)
    if (entry) entry.count++
    else counts.set(key, { color, count: 1 })
  }
  let color = fallback
  let best = 0
  for (const entry of counts.values()) {
    if (entry.count > best) {
      color = entry.color
      best = entry.count
    }
  }
  return {
    widthPts: x2 - x1,
    capHeightPts: caps.length > 0 ? Math.max(...caps) : null,
    color,
    x1,
    x2,
    y1,
    y2
  }
}

const preferredSize = (input: FitInput): number => input.segment.fontSize

const groupKey = (s: PageSegment): string => String(s.block)

const sameReflowStyle = (left: PageSegment, right: PageSegment): boolean =>
  left.family === right.family &&
  left.bold === right.bold &&
  left.italic === right.italic &&
  left.condensed === right.condensed &&
  normalizeFontName(left.fontName) === normalizeFontName(right.fontName) &&
  Math.abs(left.fontSize - right.fontSize) < 0.25

export const CHAIN_GAP_MAX_EM = 2.5

export const breaksPositionChain = (gapPts: number, nextFontSize: number): boolean =>
  gapPts > CHAIN_GAP_MAX_EM * nextFontSize

export interface FitContext {
  freeSpanRight?: (fromX: number, yLow: number, yHigh: number) => number
  nextReplacedStart?: Map<number, number>
  contentRight?: number
  /** Occupancy bound expressed in the same crop-relative visual x axis as FitInput.flowX. */
  flowSpanRight?: (fromX: number, yLow: number, yHigh: number) => number
  flowContentRight?: number
  /** Right edge of the original position-chain lane containing each segment. */
  segmentFlowRight?: ReadonlyMap<number, number>
}

interface Measured {
  input: FitInput
  ink: SegmentInk
  preferred: number
  envelope: number | null
  override: { text: string; size: number } | null
  flowGroup: string
}

interface LineFit {
  members: Measured[]
  /** Crop-relative start of this original position chain. */
  start: number
  /** Horizontal room from this position chain's start to its collision boundary. */
  available: number
  /** Sum of the original gaps inside the chain, which positioning preserves. */
  gaps: number
  /** Repeated original lane edge, or null when this chain has no cross-line lane evidence. */
  laneRight: number | null
}

/**
 * Groups a visual line into the same independent position chains used when drawing. A wide
 * tab stop ends one chain and gives the preceding text room to grow up to (but not into) the
 * next chain. Fit geometry deliberately uses flowX/widthPts rather than inkRect: inkRect is
 * in PDF user space, whose x axis is not the visual line axis on a rotated page.
 */
function lineFits(measured: Measured[], context: FitContext): Map<string, LineFit> {
  const byLine = new Map<number, Measured[]>()
  for (const m of measured) {
    const list = byLine.get(m.input.segment.line) ?? []
    list.push(m)
    byLine.set(m.input.segment.line, list)
  }
  const fits = new Map<string, LineFit>()
  for (const [line, list] of byLine) {
    list.sort((a, b) => a.input.flowX - b.input.flowX)
    const chains: Measured[][] = []
    let chain: Measured[] = []
    for (const m of list) {
      const prev = chain[chain.length - 1]
      const gap = prev
        ? Math.max(0, m.input.flowX - (prev.input.flowX + prev.input.segment.widthPts))
        : 0
      if (prev && breaksPositionChain(gap, m.input.segment.fontSize)) {
        chains.push(chain)
        chain = []
      }
      chain.push(m)
    }
    if (chain.length > 0) chains.push(chain)

    for (const [chainIndex, members] of chains.entries()) {
      let gaps = 0
      for (let i = 1; i < members.length; i++) {
        const prev = members[i - 1].input
        gaps += Math.max(0, members[i].input.flowX - (prev.flowX + prev.segment.widthPts))
      }
      const first = members[0].input
      const last = members[members.length - 1].input
      const originalRight = last.flowX + last.segment.widthPts
      const next = chains[chainIndex + 1]?.[0]
      const laneBounds = members
        .map((m) => context.segmentFlowRight?.get(m.input.segment.index))
        .filter((bound): bound is number => bound !== undefined)
      const laneRight = laneBounds.length > 0 ? Math.max(originalRight, ...laneBounds) : null
      let right = originalRight
      if (next) {
        const clearance = fittedWidth(next.input, ' ', next.preferred)
        right = Math.max(originalRight, next.input.flowX - clearance)
        if (laneRight !== null) right = Math.min(laneRight, right)
      } else {
        right = laneRight ?? originalRight
        if (context.flowSpanRight && laneRight === null) {
          const yLow = Math.min(...members.map((m) => m.input.inkRect.y))
          const yHigh = Math.max(...members.map((m) => m.input.inkRect.y + m.input.inkRect.h))
          right = Math.max(right, context.flowSpanRight(originalRight, yLow, yHigh))
        }
      }
      if (context.flowContentRight !== undefined) {
        right = Math.min(right, Math.max(context.flowContentRight, originalRight))
      }
      fits.set(`${line}:${chainIndex}`, {
        members,
        start: first.flowX,
        available: Math.max(0, right - first.flowX),
        gaps,
        laneRight
      })
    }
  }
  return fits
}

const proseFactorAt = (fit: LineFit, sizeOf: (m: Measured) => number): number => {
  const fixed =
    fit.gaps +
    fit.members.reduce(
      (sum, m) =>
        sum +
        (m.input.fixed ? fittedWidth(m.input, m.override?.text ?? m.input.text, sizeOf(m)) : 0),
      0
    )
  const prose = fit.members.reduce(
    (sum, m) =>
      sum + (m.input.fixed ? 0 : fittedWidth(m.input, m.override?.text ?? m.input.text, sizeOf(m))),
    0
  )
  if (prose <= 0) return 1
  const factor = Math.min(1, Math.max(0, fit.available - fixed) / prose)
  return factor >= 1 - FIT_EPSILON ? 1 : factor
}

export function fitSegments(
  inputs: FitInput[],
  glyphs: RemovedGlyphInfo[],
  context: FitContext = {}
): FittedSegment[] {
  const measured: Measured[] = inputs.map((input) => {
    const ink = segmentInk(glyphs, input.inkRect, input.sampledColor)
    const preferred = preferredSize(input)
    let envelope = ink.widthPts ?? (input.segment.widthPts > 0 ? input.segment.widthPts : null)
    const natural = fittedWidth(input, input.text, preferred)
    if (
      envelope !== null &&
      natural > envelope &&
      context.freeSpanRight &&
      ink.x1 !== null &&
      ink.x2 !== null &&
      ink.y1 !== null &&
      ink.y2 !== null
    ) {
      let bound = context.freeSpanRight(ink.x2, ink.y1, ink.y2)
      const next = context.nextReplacedStart?.get(input.segment.index)
      if (next !== undefined) {
        bound = Math.min(bound, next - fittedWidth(input, ' ', preferred))
      }
      if (context.contentRight !== undefined) {
        bound = Math.min(bound, Math.max(context.contentRight, ink.x2))
      }
      envelope = Math.max(envelope, Math.min(bound - ink.x1, natural))
    }
    const override: { text: string; size: number } | null = null
    return {
      input,
      ink,
      preferred,
      envelope,
      override,
      flowGroup: groupKey(input.segment)
    }
  })

  const initialFits = lineFits(measured, context)
  rewrapParagraphBlocks(measured, initialFits)

  const fits = lineFits(measured, context)

  // How much each line must shrink for its whole chain to fit, then the worst of those per
  // block: a paragraph keeps one type size throughout. Use font-size reduction before any
  // horizontal scaling so a feasible body size never renders as condensed type.
  const groupFactor = new Map<string, number>()
  for (const [, fit] of fits) {
    const lineFactor = proseFactorAt(fit, (m) => m.override?.size ?? m.preferred)
    for (const m of fit.members) {
      if (m.input.fixed || m.override) continue
      const key = m.flowGroup
      groupFactor.set(key, Math.min(groupFactor.get(key) ?? 1, lineFactor))
    }
  }

  const sizeOf = (m: Measured): number =>
    m.input.fixed
      ? m.preferred
      : m.override
        ? m.override.size
        : Math.max(
            m.input.segment.fontSize * MIN_LEGIBLE_RATIO,
            m.preferred * (groupFactor.get(m.flowGroup) ?? 1)
          )

  // Any remaining overflow is taken up by condensing, applied uniformly across the line so
  // prose letterfit stays even. Fixed anchors reserve their natural width and remain at 1.
  const segmentScale = new Map<number, number>()
  for (const [, fit] of fits) {
    const scale = proseFactorAt(fit, sizeOf)
    for (const m of fit.members) {
      segmentScale.set(m.input.segment.index, m.input.fixed ? 1 : scale)
    }
  }

  return measured.map((m) => {
    const { input, ink, override } = m
    const size = sizeOf(m)
    const text = override ? override.text : input.text
    const scale = text.length > 0 ? (segmentScale.get(input.segment.index) ?? 1) : 1
    return {
      segment: input.segment,
      text,
      font: input.picked.font,
      size,
      scale,
      widthSafety: input.picked.widthSafety,
      color: ink.color
    }
  })
}

type ReflowRun = Measured[]

const wordsFor = (members: Measured[]): string[] =>
  members
    .map((m) => m.input.text)
    .join(' ')
    .split(/\s+/)
    .filter((word) => word.length > 0)

function independentRunWrap(
  prose: ReflowRun,
  fitForSegment: ReadonlyMap<number, LineFit>
): WrappedMember[] {
  const membersPerLine = new Map<number, number>()
  for (const m of prose) {
    const line = m.input.segment.line
    membersPerLine.set(line, (membersPerLine.get(line) ?? 0) + 1)
  }
  const proseIndexes = new Set(prose.map((m) => m.input.segment.index))
  const minFactor = Math.min(
    1,
    Math.max(...prose.map((m) => (MIN_LEGIBLE_RATIO * m.input.segment.fontSize) / m.preferred))
  )
  return rewrapMembers(
    prose.map((m) => ({
      envelope:
        (membersPerLine.get(m.input.segment.line) ?? 0) > 1
          ? (m.envelope ?? 0)
          : Math.max(
              m.envelope ?? 0,
              (() => {
                const fit = fitForSegment.get(m.input.segment.index)
                if (!fit) return 0
                const reserved =
                  fit.gaps +
                  fit.members.reduce(
                    (sum, other) =>
                      sum +
                      (proseIndexes.has(other.input.segment.index)
                        ? 0
                        : fittedWidth(
                            other.input,
                            other.override?.text ?? other.input.text,
                            other.override?.size ?? other.preferred
                          )),
                    0
                  )
                return Math.max(0, fit.available - reserved)
              })()
            ),
      baseSize: m.preferred,
      font: m.input.picked.font,
      widthSafety: m.input.picked.widthSafety,
      text: m.input.text
    })),
    minFactor,
    FALLBACK_GLYPH_WIDTH
  )
}

function coupledRunComponents(
  runs: ReflowRun[],
  fitForSegment: ReadonlyMap<number, LineFit>
): ReflowRun[][] {
  const parent = runs.map((_, index) => index)
  const find = (index: number): number => {
    if (parent[index] !== index) parent[index] = find(parent[index])
    return parent[index]
  }
  const union = (left: number, right: number): void => {
    const leftRoot = find(left)
    const rightRoot = find(right)
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot
  }
  const runsByFit = new Map<LineFit, number[]>()
  for (const [runIndex, run] of runs.entries()) {
    for (const fit of new Set(
      run
        .map((m) => fitForSegment.get(m.input.segment.index))
        .filter((fit): fit is LineFit => fit !== undefined)
    )) {
      const indexes = runsByFit.get(fit) ?? []
      indexes.push(runIndex)
      runsByFit.set(fit, indexes)
    }
  }
  for (const indexes of runsByFit.values()) {
    for (let i = 1; i < indexes.length; i++) union(indexes[0], indexes[i])
  }
  const components = new Map<number, ReflowRun[]>()
  for (const [index, run] of runs.entries()) {
    const root = find(index)
    const component = components.get(root) ?? []
    component.push(run)
    components.set(root, component)
  }
  return [...components.values()]
}

/**
 * Exact feasibility oracle for prose runs coupled by a shared line around fixed anchors.
 * Each run enumerates its ordered word partitions lazily. The DFS rejects a partition as
 * soon as the accumulated widths, fixed content, and original gaps exceed a line's capacity.
 */
function jointWrapAtFactor(
  runs: ReflowRun[],
  fitForSegment: ReadonlyMap<number, LineFit>,
  factor: number
): Map<Measured, WrappedMember> | null {
  const variable = new Set(runs.flat())
  const relevantFits = new Set(
    runs
      .flat()
      .map((m) => fitForSegment.get(m.input.segment.index))
      .filter((fit): fit is LineFit => fit !== undefined)
  )
  const remaining = new Map<LineFit, number>()
  for (const fit of relevantFits) {
    let available = fit.available - fit.gaps
    for (const m of fit.members) {
      if (variable.has(m)) continue
      available -= fittedWidth(
        m.input,
        m.override?.text ?? m.input.text,
        m.override?.size ?? m.preferred
      )
    }
    if (available < -FIT_EPSILON) return null
    remaining.set(fit, Math.max(0, available))
  }

  const states = runs
    .map((members) => {
      const membersPerLine = new Map<number, number>()
      for (const m of members) {
        const line = m.input.segment.line
        membersPerLine.set(line, (membersPerLine.get(line) ?? 0) + 1)
      }
      const words = wordsFor(members)
      const countMemo = new Map<string, number>()
      const countLocalWraps = (memberIndex: number, wordIndex: number): number => {
        if (memberIndex >= members.length) return wordIndex === words.length ? 1 : 0
        const key = `${memberIndex}:${wordIndex}`
        const cached = countMemo.get(key)
        if (cached !== undefined) return cached
        const m = members[memberIndex]
        const fit = fitForSegment.get(m.input.segment.index)
        const lineCapacity = fit ? (remaining.get(fit) ?? 0) : 0
        const ownEnvelope =
          (membersPerLine.get(m.input.segment.line) ?? 0) > 1
            ? (m.envelope ?? 0)
            : Number.POSITIVE_INFINITY
        const capacity = Math.min(lineCapacity, ownEnvelope)
        const lastMember = memberIndex === members.length - 1
        const minimumEnd = lastMember ? words.length : wordIndex
        let count = 0
        for (let end = words.length; end >= minimumEnd; end--) {
          const text = words.slice(wordIndex, end).join(' ')
          const width = fittedWidth(m.input, text, m.preferred * factor)
          if (width > capacity + FIT_EPSILON) continue
          count += countLocalWraps(memberIndex + 1, end)
          if (count >= Number.MAX_SAFE_INTEGER) {
            count = Number.MAX_SAFE_INTEGER
            break
          }
        }
        countMemo.set(key, count)
        return count
      }
      return {
        members,
        membersPerLine,
        words,
        candidateCount: countLocalWraps(0, 0)
      }
    })
    .sort((left, right) => left.candidateCount - right.candidateCount)
  if (states.some((state) => state.candidateCount === 0)) return null
  const assignments = new Map<Measured, WrappedMember>()
  const fitIds = new Map([...relevantFits].map((fit, index) => [fit, index]))
  const suffixFits: Array<Set<LineFit>> = Array.from(
    { length: states.length + 1 },
    () => new Set<LineFit>()
  )
  for (let index = states.length - 1; index >= 0; index--) {
    suffixFits[index] = new Set(suffixFits[index + 1])
    for (const m of states[index].members) {
      const fit = fitForSegment.get(m.input.segment.index)
      if (fit) suffixFits[index].add(fit)
    }
  }
  const failedStates = new Set<string>()

  const assignRun = (runIndex: number): boolean => {
    if (runIndex >= states.length) return true
    const stateKey = `${runIndex}|${[...suffixFits[runIndex]]
      .sort((left, right) => (fitIds.get(left) ?? 0) - (fitIds.get(right) ?? 0))
      .map((fit) => `${fitIds.get(fit)}:${String(remaining.get(fit) ?? 0)}`)
      .join(',')}`
    if (failedStates.has(stateKey)) return false
    const state = states[runIndex]
    const assignMember = (memberIndex: number, wordIndex: number): boolean => {
      if (memberIndex >= state.members.length) {
        return wordIndex === state.words.length && assignRun(runIndex + 1)
      }
      const m = state.members[memberIndex]
      const fit = fitForSegment.get(m.input.segment.index)
      if (!fit) return false
      const lineRemaining = remaining.get(fit)
      if (lineRemaining === undefined) return false
      const ownEnvelope =
        (state.membersPerLine.get(m.input.segment.line) ?? 0) > 1
          ? (m.envelope ?? 0)
          : Number.POSITIVE_INFINITY
      const lastMember = memberIndex === state.members.length - 1
      const minimumEnd = lastMember ? state.words.length : wordIndex
      for (let end = state.words.length; end >= minimumEnd; end--) {
        const text = state.words.slice(wordIndex, end).join(' ')
        const size = m.preferred * factor
        const width = fittedWidth(m.input, text, size)
        if (width > ownEnvelope + FIT_EPSILON || width > lineRemaining + FIT_EPSILON) {
          continue
        }
        remaining.set(fit, lineRemaining - width)
        assignments.set(m, { text, size })
        if (assignMember(memberIndex + 1, end)) return true
        assignments.delete(m)
        remaining.set(fit, lineRemaining)
      }
      return false
    }
    const feasible = assignMember(0, 0)
    if (!feasible) failedStates.add(stateKey)
    return feasible
  }

  return assignRun(0) ? new Map(assignments) : null
}

function maximumJointWrap(
  runs: ReflowRun[],
  fitForSegment: ReadonlyMap<number, LineFit>
): Map<Measured, WrappedMember> | null {
  const fullSize = jointWrapAtFactor(runs, fitForSegment, 1)
  if (fullSize) return fullSize

  const minFactor = Math.min(
    1,
    Math.max(
      ...runs.flat().map((m) => (MIN_LEGIBLE_RATIO * m.input.segment.fontSize) / m.preferred)
    )
  )
  let best = jointWrapAtFactor(runs, fitForSegment, minFactor)
  if (!best) return null

  let feasibleFactor = minFactor
  let infeasibleFactor = 1
  for (let i = 0; i < SIZE_SEARCH_STEPS; i++) {
    const candidateFactor = (feasibleFactor + infeasibleFactor) / 2
    const candidate = jointWrapAtFactor(runs, fitForSegment, candidateFactor)
    if (candidate) {
      feasibleFactor = candidateFactor
      best = candidate
    } else {
      infeasibleFactor = candidateFactor
    }
  }
  return best
}

function applyOverrides(prose: ReflowRun, wrapped: WrappedMember[]): void {
  for (const [index, m] of prose.entries()) m.override = wrapped[index]
}

function rewrapParagraphBlocks(measured: Measured[], fits: Map<string, LineFit>): void {
  const fitFactor = new Map<number, number>()
  const fitForSegment = new Map<number, LineFit>()
  for (const fit of fits.values()) {
    const factor = proseFactorAt(fit, (m) => m.preferred)
    for (const m of fit.members) {
      fitFactor.set(m.input.segment.index, factor)
      fitForSegment.set(m.input.segment.index, fit)
    }
  }
  const byBlock = new Map<string, Measured[]>()
  for (const m of measured) {
    const key = groupKey(m.input.segment)
    const list = byBlock.get(key) ?? []
    list.push(m)
    byBlock.set(key, list)
  }

  for (const [block, blockMembers] of byBlock) {
    const lanes: Array<{
      start: number
      fontSize: number
      laneRights: Set<number>
      members: Measured[]
    }> = []
    for (const m of [...blockMembers].sort((left, right) => {
      const leftStart = fitForSegment.get(left.input.segment.index)?.start ?? left.input.flowX
      const rightStart = fitForSegment.get(right.input.segment.index)?.start ?? right.input.flowX
      return leftStart - rightStart
    })) {
      const start = fitForSegment.get(m.input.segment.index)?.start ?? m.input.flowX
      let lane = lanes.find(
        (candidate) =>
          Math.abs(candidate.start - start) <=
          CHAIN_GAP_MAX_EM * Math.max(candidate.fontSize, m.input.segment.fontSize)
      )
      if (!lane) {
        lane = {
          start,
          fontSize: m.input.segment.fontSize,
          laneRights: new Set(),
          members: []
        }
        lanes.push(lane)
      }
      lane.fontSize = Math.max(lane.fontSize, m.input.segment.fontSize)
      const laneRight = fitForSegment.get(m.input.segment.index)?.laneRight
      if (laneRight !== null && laneRight !== undefined) lane.laneRights.add(laneRight)
      lane.members.push(m)
    }

    const normalizedLanes: typeof lanes = []
    for (const lane of [...lanes].sort((left, right) => {
      const leftLines = new Set(left.members.map((m) => m.input.segment.line)).size
      const rightLines = new Set(right.members.map((m) => m.input.segment.line)).size
      return rightLines - leftLines
    })) {
      const lines = new Set(lane.members.map((m) => m.input.segment.line))
      const target = normalizedLanes.find((candidate) => {
        const candidateLines = new Set(candidate.members.map((m) => m.input.segment.line))
        const overlapsLine = [...lines].some((line) => candidateLines.has(line))
        const sharesLaneRight = [...lane.laneRights].some((right) =>
          candidate.laneRights.has(right)
        )
        const startsTogether =
          Math.abs(candidate.start - lane.start) <=
          CHAIN_GAP_MAX_EM * Math.max(candidate.fontSize, lane.fontSize)
        return !overlapsLine && (sharesLaneRight || startsTogether)
      })
      if (!target) {
        normalizedLanes.push(lane)
        continue
      }
      target.members.push(...lane.members)
      target.fontSize = Math.max(target.fontSize, lane.fontSize)
      for (const right of lane.laneRights) target.laneRights.add(right)
    }

    for (const [laneIndex, lane] of normalizedLanes.entries()) {
      const flowLane = `${block}:lane:${laneIndex}`
      const members = lane.members.sort(
        (a, b) => a.input.segment.line - b.input.segment.line || a.input.flowX - b.input.flowX
      )
      for (const m of members) m.flowGroup = flowLane
      const runs: ReflowRun[] = []
      let run: ReflowRun = []
      const flush = (): void => {
        if (run.length > 0) runs.push(run)
        run = []
      }
      for (const m of members) {
        if (m.input.fixed) {
          flush()
          continue
        }
        const prior = run[run.length - 1]
        const crossesChainOnLine =
          prior !== undefined &&
          prior.input.segment.line === m.input.segment.line &&
          fitForSegment.get(prior.input.segment.index) !== fitForSegment.get(m.input.segment.index)
        if (
          prior &&
          (!sameReflowStyle(prior.input.segment, m.input.segment) || crossesChainOnLine)
        ) {
          flush()
        }
        run.push(m)
      }
      flush()
      for (const [runIndex, prose] of runs.entries()) {
        for (const m of prose) m.flowGroup = `${flowLane}:run:${runIndex}`
      }

      for (const component of coupledRunComponents(runs, fitForSegment)) {
        const needsReflow = component.some((prose) =>
          prose.some((m) => (fitFactor.get(m.input.segment.index) ?? 1) < 1)
        )
        if (!needsReflow) continue
        if (component.length === 1) {
          applyOverrides(component[0], independentRunWrap(component[0], fitForSegment))
          continue
        }
        const joint = maximumJointWrap(component, fitForSegment)
        if (joint) {
          for (const prose of component) {
            for (const m of prose) m.override = joint.get(m) ?? null
          }
          continue
        }
        // If even the legibility floor has no ordered solution (for example one unbreakable
        // token), retain the established forced fallback; final line fitting may condense it.
        for (const prose of component) {
          applyOverrides(prose, independentRunWrap(prose, fitForSegment))
        }
      }
    }
  }
}
