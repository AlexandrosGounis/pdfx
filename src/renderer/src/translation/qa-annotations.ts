import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFRef,
  PDFString
} from 'pdf-lib'
import type { PDFContext, PDFObject } from 'pdf-lib'
import { asArray, asDict, asName, asNumber, resolve } from '../pdfx/redact/lookup'

const name = PDFName.of.bind(PDFName)
const MAX_DESTINATION_DEPTH = 8

type NormalizedDestination =
  | null
  | boolean
  | number
  | { name: string }
  | { string: string }
  | { page: 'self' | 'missing' | number }
  | { unsupported: string }
  | NormalizedDestination[]

interface NormalizedAnnotation {
  subtype: string | null
  rect: number[] | null
  action: string | null
  namedAction: string | null
  uri: string | null
  destination: NormalizedDestination
  actionDestination: NormalizedDestination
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

function textValue(context: PDFContext, value: PDFObject | undefined): string | null {
  const resolved = resolve(context, value)
  if (resolved instanceof PDFString || resolved instanceof PDFHexString) {
    return resolved.decodeText()
  }
  if (resolved instanceof PDFName) return resolved.decodeText()
  return null
}

function normalizeRect(context: PDFContext, value: PDFObject | undefined): number[] | null {
  const array = asArray(context, value)
  if (!array || array.size() !== 4) return null
  const values: number[] = []
  for (let index = 0; index < 4; index++) {
    const coordinate = asNumber(context, array.get(index))
    if (coordinate === undefined || !Number.isFinite(coordinate)) return null
    values.push(coordinate)
  }
  return [
    rounded(Math.min(values[0], values[2])),
    rounded(Math.min(values[1], values[3])),
    rounded(Math.max(values[0], values[2])),
    rounded(Math.max(values[1], values[3]))
  ]
}

function normalizeDestination(
  context: PDFContext,
  value: PDFObject | undefined,
  pageByRef: Map<string, number>,
  currentPageIndex: number,
  currentPage: PDFDict,
  currentAnnotationRef: string | null,
  seenRefs: Set<string>,
  depth = 0
): NormalizedDestination {
  if (value === undefined || value === PDFNull) return null
  if (depth >= MAX_DESTINATION_DEPTH) return { unsupported: 'depth' }
  if (value instanceof PDFRef) {
    const tag = value.toString()
    const pageIndex = pageByRef.get(tag)
    if (pageIndex !== undefined) {
      return { page: pageIndex === currentPageIndex ? 'self' : pageIndex }
    }
    if (seenRefs.has(tag)) return { unsupported: 'cycle' }
    seenRefs.add(tag)
    try {
      const resolved = context.lookup(value)
      if (resolved instanceof PDFDict && asName(context, resolved.get(name('Type'))) === 'Page') {
        const copiedAnnotations = asArray(context, resolved.get(name('Annots')))
        const containsCurrentAnnotation =
          currentAnnotationRef !== null &&
          copiedAnnotations !== undefined &&
          Array.from({ length: copiedAnnotations.size() }, (_, index) =>
            copiedAnnotations.get(index)
          ).some(
            (annotation) =>
              annotation instanceof PDFRef && annotation.toString() === currentAnnotationRef
          )
        const sameCopiedPage =
          containsCurrentAnnotation ||
          (currentAnnotationRef === null &&
            ['Annots', 'MediaBox', 'CropBox', 'Rotate'].every((key) => {
              const current = currentPage.get(name(key))
              const copied = resolved.get(name(key))
              return current === undefined && copied === undefined
                ? true
                : current !== undefined &&
                    copied !== undefined &&
                    current.toString() === copied.toString()
            }))
        return { page: sameCopiedPage ? 'self' : 'missing' }
      }
      return normalizeDestination(
        context,
        resolved,
        pageByRef,
        currentPageIndex,
        currentPage,
        currentAnnotationRef,
        seenRefs,
        depth + 1
      )
    } catch {
      return { page: 'missing' }
    }
  }
  if (value instanceof PDFArray) {
    const normalized: NormalizedDestination[] = []
    for (let index = 0; index < value.size(); index++) {
      normalized.push(
        normalizeDestination(
          context,
          value.get(index),
          pageByRef,
          currentPageIndex,
          currentPage,
          currentAnnotationRef,
          new Set(seenRefs),
          depth + 1
        )
      )
    }
    return normalized
  }
  if (value instanceof PDFName) return { name: value.decodeText() }
  if (value instanceof PDFString || value instanceof PDFHexString) {
    return { string: value.decodeText() }
  }
  if (value instanceof PDFNumber) return rounded(value.asNumber())
  if (value instanceof PDFBool) return value.asBoolean()
  if (value instanceof PDFDict) {
    const destination = value.get(name('D'))
    return destination
      ? normalizeDestination(
          context,
          destination,
          pageByRef,
          currentPageIndex,
          currentPage,
          currentAnnotationRef,
          seenRefs,
          depth + 1
        )
      : { unsupported: 'dictionary' }
  }
  return { unsupported: value.constructor.name }
}

function normalizedAnnotation(
  context: PDFContext,
  annotation: PDFDict,
  pageByRef: Map<string, number>,
  currentPageIndex: number,
  currentPage: PDFDict,
  currentAnnotationRef: string | null
): NormalizedAnnotation {
  const action = asDict(context, annotation.get(name('A')))
  return {
    subtype: asName(context, annotation.get(name('Subtype'))) ?? null,
    rect: normalizeRect(context, annotation.get(name('Rect'))),
    action: action ? (asName(context, action.get(name('S'))) ?? null) : null,
    namedAction: action ? textValue(context, action.get(name('N'))) : null,
    uri: action ? textValue(context, action.get(name('URI'))) : null,
    destination: normalizeDestination(
      context,
      annotation.get(name('Dest')),
      pageByRef,
      currentPageIndex,
      currentPage,
      currentAnnotationRef,
      new Set()
    ),
    actionDestination: normalizeDestination(
      context,
      action?.get(name('D')),
      pageByRef,
      currentPageIndex,
      currentPage,
      currentAnnotationRef,
      new Set()
    )
  }
}

async function readPageAnnotations(
  bytes: Uint8Array,
  pageIndex: number
): Promise<NormalizedAnnotation[]> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true })
  const pages = doc.getPages()
  const page = pages[pageIndex]
  if (!page) throw new Error(`Missing page ${pageIndex}`)
  const pageByRef = new Map(pages.map((candidate, index) => [candidate.ref.toString(), index]))
  const annotations = page.node.Annots()
  if (!annotations) return []
  const normalized: NormalizedAnnotation[] = []
  for (let index = 0; index < annotations.size(); index++) {
    const annotationObject = annotations.get(index)
    const annotation = asDict(doc.context, annotationObject)
    const annotationRef = annotationObject instanceof PDFRef ? annotationObject.toString() : null
    normalized.push(
      annotation
        ? normalizedAnnotation(
            doc.context,
            annotation,
            pageByRef,
            pageIndex,
            page.node,
            annotationRef
          )
        : {
            subtype: null,
            rect: null,
            action: null,
            namedAction: null,
            uri: null,
            destination: { unsupported: 'annotation' },
            actionDestination: null
          }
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
 * Object numbers are deliberately absent from the fingerprints; current-page destinations are
 * normalized to `self`, so source page N and its one-page candidate compare equal.
 */
export async function annotationIntegrityMessage(
  input: AnnotationComparisonInput
): Promise<string | null> {
  const [source, candidate] = await Promise.all([
    readPageAnnotations(input.sourceBytes, input.sourcePageIndex),
    readPageAnnotations(input.candidateBytes, input.candidatePageIndex)
  ])
  if (JSON.stringify(source) === JSON.stringify(candidate)) return null
  return `Annotation structure changed (source count ${source.length}, candidate count ${candidate.length})`
}
