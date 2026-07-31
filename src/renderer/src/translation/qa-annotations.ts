import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
  decodePDFRawStream
} from 'pdf-lib'
import type { PDFContext, PDFObject } from 'pdf-lib'
import {
  readPageProvenance,
  semanticDestination,
  type DestinationTailValue
} from '../pdfx/navigation'
import { asArray, asDict, asName, resolve } from '../pdfx/redact/lookup'

const name = PDFName.of.bind(PDFName)
const MAX_SEMANTIC_DEPTH = 64
const MAX_SEMANTIC_NODES = 10_000

type NormalizedValue =
  | null
  | boolean
  | number
  | { name: string }
  | { string: string }
  | { page: 'self' | 'missing' | number }
  | { bytes: string }
  | { reference: number }
  | NormalizedValue[]
  | { [key: string]: NormalizedValue }

interface NormalizationState {
  doc: PDFDocument
  context: PDFContext
  pageByRef: Map<string, number>
  currentPageIndex: number
  currentPageOrigin: number
  currentPage: PDFDict
  currentAnnotationRef: string | null
  seen: Map<PDFObject, number>
  nodes: number
}

export interface AnnotationComparisonInput {
  sourceBytes: Uint8Array
  sourcePageIndex: number
  candidateBytes: Uint8Array
  candidatePageIndex: number
}

const rounded = (value: number): number => {
  const result = Math.round(value * 1_000_000) / 1_000_000
  return Object.is(result, -0) ? 0 : result
}

const bytesHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

const isPrivateKey = (key: string): boolean => key.startsWith('PDFx')

function sameCopiedPage(state: NormalizationState, page: PDFDict): boolean {
  const annotations = asArray(state.context, page.get(name('Annots')))
  if (
    state.currentAnnotationRef !== null &&
    annotations &&
    Array.from({ length: annotations.size() }, (_, index) => annotations.get(index)).some(
      (annotation) =>
        annotation instanceof PDFRef && annotation.toString() === state.currentAnnotationRef
    )
  ) {
    return true
  }
  return (
    state.currentAnnotationRef === null &&
    ['Annots', 'MediaBox', 'CropBox', 'Rotate'].every((key) => {
      const current = state.currentPage.get(name(key))
      const copied = page.get(name(key))
      return current === undefined && copied === undefined
        ? true
        : current !== undefined &&
            copied !== undefined &&
            current.toString() === copied.toString()
    })
  )
}

function normalizedPageReference(
  state: NormalizationState,
  value: PDFObject | undefined
): NormalizedValue | null {
  if (!(value instanceof PDFRef)) return null
  const pageIndex = state.pageByRef.get(value.toString())
  if (pageIndex !== undefined) {
    return { page: pageIndex === state.currentPageIndex ? 'self' : pageIndex }
  }
  const resolved = resolve(state.context, value)
  if (resolved instanceof PDFDict && asName(state.context, resolved.get(name('Type'))) === 'Page') {
    return { page: sameCopiedPage(state, resolved) ? 'self' : 'missing' }
  }
  return null
}

function tailValue(value: DestinationTailValue): NormalizedValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) return value.map(tailValue)
  if ('name' in value) return { name: value.name }
  return { string: value.string }
}

function normalizedDestination(
  state: NormalizationState,
  container: PDFDict,
  key: PDFName
): NormalizedValue {
  const destination = semanticDestination(
    state.doc,
    container,
    key,
    state.currentPageIndex
  )
  if (!destination) return null
  return [
    {
      page:
        destination.pageIndex === state.currentPageOrigin ? 'self' : destination.pageIndex
    },
    ...destination.tail.map(tailValue)
  ]
}

function enterObject(
  state: NormalizationState,
  value: PDFObject,
  depth: number
): { reference: NormalizedValue | null; id: number } {
  if (depth > MAX_SEMANTIC_DEPTH) throw new Error('Annotation semantic depth exceeded')
  state.nodes += 1
  if (state.nodes > MAX_SEMANTIC_NODES) throw new Error('Annotation semantic size exceeded')
  const existing = state.seen.get(value)
  if (existing !== undefined) return { reference: { reference: existing }, id: existing }
  const id = state.seen.size
  state.seen.set(value, id)
  return { reference: null, id }
}

function normalizeDictionary(
  state: NormalizationState,
  dict: PDFDict,
  depth: number,
  special: (key: string, value: PDFObject | undefined) => NormalizedValue | undefined
): NormalizedValue {
  const entered = enterObject(state, dict, depth)
  if (entered.reference) return entered.reference
  const result: Record<string, NormalizedValue> = {}
  const entries = [...dict.entries()]
    .map(([key, value]) => [key.decodeText(), value] as const)
    .filter(([key]) => !isPrivateKey(key))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  for (const [key, value] of entries) {
    const normalized = special(key, value)
    result[key] =
      normalized === undefined ? normalizeObject(state, value, depth + 1) : normalized
  }
  return result
}

function normalizeAction(
  state: NormalizationState,
  value: PDFObject | undefined,
  depth: number
): NormalizedValue {
  const resolved = resolve(state.context, value)
  if (resolved instanceof PDFArray) {
    const entered = enterObject(state, resolved, depth)
    if (entered.reference) return entered.reference
    return Array.from({ length: resolved.size() }, (_, index) =>
      normalizeAction(state, resolved.get(index), depth + 1)
    )
  }
  if (!(resolved instanceof PDFDict)) return normalizeObject(state, value, depth)
  const actionType = asName(state.context, resolved.get(name('S')))
  return normalizeDictionary(state, resolved, depth, (key, nested) => {
    if (key === 'D' && actionType === 'GoTo') {
      return normalizedDestination(state, resolved, name('D'))
    }
    if (key === 'Next') return normalizeAction(state, nested, depth + 1)
    return undefined
  })
}

function normalizeAdditionalActions(
  state: NormalizationState,
  value: PDFObject | undefined,
  depth: number
): NormalizedValue {
  const actions = asDict(state.context, value)
  if (!actions) return normalizeObject(state, value, depth)
  return normalizeDictionary(state, actions, depth, (_key, action) =>
    normalizeAction(state, action, depth + 1)
  )
}

function normalizeStream(
  state: NormalizationState,
  stream: PDFRawStream,
  depth: number
): NormalizedValue {
  const entered = enterObject(state, stream, depth)
  if (entered.reference) return entered.reference
  let decoded: Uint8Array
  try {
    decoded = decodePDFRawStream(stream).decode()
  } catch {
    throw new Error('Unreadable annotation stream')
  }
  const dictionary = normalizeDictionary(state, stream.dict, depth + 1, (key) =>
    ['Length', 'Filter', 'DecodeParms'].includes(key) ? null : undefined
  )
  return {
    dictionary,
    content: { bytes: bytesHex(decoded) }
  }
}

function normalizeObject(
  state: NormalizationState,
  value: PDFObject | undefined,
  depth: number
): NormalizedValue {
  if (value === undefined || value === PDFNull) return null
  const page = normalizedPageReference(state, value)
  if (page) return page
  const resolved = resolve(state.context, value)
  if (resolved === undefined || resolved === PDFNull) return null
  if (resolved instanceof PDFBool) return resolved.asBoolean()
  if (resolved instanceof PDFNumber) return rounded(resolved.asNumber())
  if (resolved instanceof PDFName) return { name: resolved.decodeText() }
  if (resolved instanceof PDFString || resolved instanceof PDFHexString) {
    return { string: resolved.decodeText() }
  }
  if (resolved instanceof PDFRawStream) return normalizeStream(state, resolved, depth)
  if (resolved instanceof PDFArray) {
    const entered = enterObject(state, resolved, depth)
    if (entered.reference) return entered.reference
    return Array.from({ length: resolved.size() }, (_, index) =>
      normalizeObject(state, resolved.get(index), depth + 1)
    )
  }
  if (resolved instanceof PDFDict) {
    if (asName(state.context, resolved.get(name('Type'))) === 'Page') {
      return { page: sameCopiedPage(state, resolved) ? 'self' : 'missing' }
    }
    return normalizeDictionary(state, resolved, depth, () => undefined)
  }
  throw new Error(`Unsupported annotation object ${resolved.constructor.name}`)
}

function normalizeAnnotation(
  state: NormalizationState,
  annotation: PDFDict
): NormalizedValue {
  return normalizeDictionary(state, annotation, 0, (key, value) => {
    if (key === 'Dest') return normalizedDestination(state, annotation, name('Dest'))
    if (key === 'A') return normalizeAction(state, value, 1)
    if (key === 'AA') return normalizeAdditionalActions(state, value, 1)
    return undefined
  })
}

async function readPageAnnotations(
  bytes: Uint8Array,
  pageIndex: number
): Promise<NormalizedValue[]> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true })
  const pages = doc.getPages()
  const page = pages[pageIndex]
  if (!page) throw new Error(`Missing page ${pageIndex}`)
  const currentPageOrigin = readPageProvenance(doc.context, page)?.pageIndex ?? pageIndex
  const annotations = page.node.Annots()
  if (!annotations) return []
  const normalized: NormalizedValue[] = []
  for (let index = 0; index < annotations.size(); index++) {
    const annotationObject = annotations.get(index)
    const annotation = asDict(doc.context, annotationObject)
    if (!annotation) throw new Error('Unreadable annotation dictionary')
    normalized.push(
      normalizeAnnotation(
        {
          doc,
          context: doc.context,
          pageByRef: new Map(pages.map((candidate, pageIndex) => [
            candidate.ref.toString(),
            pageIndex
          ])),
          currentPageIndex: pageIndex,
          currentPageOrigin,
          currentPage: page.node,
          currentAnnotationRef:
            annotationObject instanceof PDFRef ? annotationObject.toString() : null,
          seen: new Map(),
          nodes: 0
        },
        annotation
      )
    )
  }
  return normalized.sort((left, right) => {
    const a = JSON.stringify(left)
    const b = JSON.stringify(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
}

/**
 * Returns a blocking-reader message when candidate annotations no longer match the source.
 * Indirect object numbers and copied page refs are normalized structurally. Unknown, cyclic,
 * oversized, or unreadable semantic payloads fail closed instead of collapsing to equality.
 */
export async function annotationIntegrityMessage(
  input: AnnotationComparisonInput
): Promise<string | null> {
  try {
    const [source, candidate] = await Promise.all([
      readPageAnnotations(input.sourceBytes, input.sourcePageIndex),
      readPageAnnotations(input.candidateBytes, input.candidatePageIndex)
    ])
    if (JSON.stringify(source) === JSON.stringify(candidate)) return null
    return `Annotation structure changed (source count ${source.length}, candidate count ${candidate.length})`
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `Annotation structure is unreadable: ${message}`
  }
}
