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
import type { PDFContext, PDFObject, PDFPage } from 'pdf-lib'
import { sha256 } from '../translation/hash'
import { asArray, asDict, asName, asNumber, resolve } from './redact/lookup'

const name = PDFName.of.bind(PDFName)
const PAGE_PROVENANCE = name('PDFxPageProvenance')
const DESTINATION_PROVENANCE = name('PDFxDestinationProvenance')

export type DestinationTailValue =
  | null
  | boolean
  | number
  | { name: string }
  | { string: string }
  | DestinationTailValue[]

export interface PageProvenance {
  sourceHash: string
  pageIndex: number
}

export interface DestinationProvenance extends PageProvenance {
  tail: DestinationTailValue[]
}

export interface SemanticDestination {
  pageIndex: number
  tail: DestinationTailValue[]
}

interface ResolvedDestination extends DestinationProvenance {
  destinationName: string | null
}

const textValue = (context: PDFContext, value: PDFObject | undefined): string | null => {
  const resolved = resolve(context, value)
  if (resolved instanceof PDFString || resolved instanceof PDFHexString) {
    return resolved.decodeText()
  }
  if (resolved instanceof PDFName) return resolved.decodeText()
  return null
}

function provenanceDict(
  context: PDFContext,
  value: PDFObject | undefined
): PDFDict | undefined {
  return asDict(context, value)
}

function readHash(context: PDFContext, dict: PDFDict): string {
  const sourceHash = textValue(context, dict.get(name('SourceHash')))
  if (!sourceHash || !/^[a-f0-9]{64}$/u.test(sourceHash)) {
    throw new Error('Malformed PDFx navigation source hash')
  }
  return sourceHash
}

function readPageIndex(context: PDFContext, dict: PDFDict): number {
  const pageIndex = asNumber(context, dict.get(name('PageIndex')))
  if (pageIndex === undefined || !Number.isInteger(pageIndex) || pageIndex < 0) {
    throw new Error('Malformed PDFx navigation page index')
  }
  return pageIndex
}

export function readPageProvenance(
  context: PDFContext,
  page: PDFPage
): PageProvenance | null {
  const dict = provenanceDict(context, page.node.get(PAGE_PROVENANCE))
  return dict
    ? {
        sourceHash: readHash(context, dict),
        pageIndex: readPageIndex(context, dict)
      }
    : null
}

export function setPageProvenance(
  context: PDFContext,
  page: PDFPage,
  provenance: PageProvenance
): void {
  page.node.set(
    PAGE_PROVENANCE,
    context.obj({
      SourceHash: PDFHexString.fromText(provenance.sourceHash),
      PageIndex: provenance.pageIndex
    })
  )
}

function encodeTailValue(context: PDFContext, value: PDFObject): DestinationTailValue {
  const resolved = resolve(context, value)
  if (resolved === undefined || resolved === PDFNull) return null
  if (resolved instanceof PDFBool) return resolved.asBoolean()
  if (resolved instanceof PDFNumber) return resolved.asNumber()
  if (resolved instanceof PDFName) return { name: resolved.decodeText() }
  if (resolved instanceof PDFString || resolved instanceof PDFHexString) {
    return { string: resolved.decodeText() }
  }
  if (resolved instanceof PDFArray) {
    return Array.from({ length: resolved.size() }, (_, index) =>
      encodeTailValue(context, resolved.get(index))
    )
  }
  throw new Error(`Unsupported destination operand ${resolved.constructor.name}`)
}

function decodeTailValue(context: PDFContext, value: DestinationTailValue): PDFObject {
  if (value === null) return PDFNull
  if (typeof value === 'boolean') return value ? PDFBool.True : PDFBool.False
  if (typeof value === 'number') return PDFNumber.of(value)
  if (Array.isArray(value)) {
    return context.obj(value.map((entry) => decodeTailValue(context, entry)))
  }
  if ('name' in value) return PDFName.of(value.name)
  return PDFHexString.fromText(value.string)
}

const validTailValue = (value: unknown): value is DestinationTailValue => {
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(validTailValue)
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    (Object.keys(record).length === 1 && typeof record.name === 'string') ||
    (Object.keys(record).length === 1 && typeof record.string === 'string')
  )
}

export function readDestinationProvenance(
  context: PDFContext,
  container: PDFDict
): DestinationProvenance | null {
  const dict = provenanceDict(context, container.get(DESTINATION_PROVENANCE))
  if (!dict) return null
  const encodedTail = textValue(context, dict.get(name('Tail')))
  let tail: unknown
  try {
    tail = encodedTail === null ? null : JSON.parse(encodedTail)
  } catch {
    throw new Error('Malformed PDFx destination tail')
  }
  if (!Array.isArray(tail) || !tail.every(validTailValue)) {
    throw new Error('Malformed PDFx destination tail')
  }
  return {
    sourceHash: readHash(context, dict),
    pageIndex: readPageIndex(context, dict),
    tail
  }
}

function setDestinationProvenance(
  context: PDFContext,
  container: PDFDict,
  provenance: DestinationProvenance
): void {
  container.set(
    DESTINATION_PROVENANCE,
    context.obj({
      SourceHash: PDFHexString.fromText(provenance.sourceHash),
      PageIndex: provenance.pageIndex,
      Tail: PDFHexString.fromText(JSON.stringify(provenance.tail))
    })
  )
}

function pageByRef(doc: PDFDocument): Map<string, number> {
  return new Map(doc.getPages().map((page, index) => [page.ref.toString(), index]))
}

function namedDestinationEntries(doc: PDFDocument): Map<string, PDFObject> {
  const context = doc.context
  const entries = new Map<string, PDFObject>()
  const legacy = asDict(context, doc.catalog.get(name('Dests')))
  if (legacy) {
    for (const [key, value] of legacy.entries()) entries.set(key.decodeText(), value)
  }

  const names = asDict(context, doc.catalog.get(name('Names')))
  const root = names ? asDict(context, names.get(name('Dests'))) : undefined
  if (!root) return entries
  const pending = [root]
  const seen = new Set<PDFDict>()
  while (pending.length > 0) {
    const node = pending.pop() as PDFDict
    if (seen.has(node)) continue
    seen.add(node)
    const values = asArray(context, node.get(name('Names')))
    if (values) {
      for (let index = 0; index + 1 < values.size(); index += 2) {
        const key = textValue(context, values.get(index))
        if (key !== null) entries.set(key, values.get(index + 1))
      }
    }
    const kids = asArray(context, node.get(name('Kids')))
    if (!kids) continue
    for (let index = 0; index < kids.size(); index++) {
      const child = asDict(context, kids.get(index))
      if (child) pending.push(child)
    }
  }
  return entries
}

function destinationArray(
  context: PDFContext,
  value: PDFObject | undefined,
  named: Map<string, PDFObject>,
  seenNames = new Set<string>()
): { array: PDFArray; destinationName: string | null } | null {
  const destinationName = textValue(context, value)
  if (destinationName !== null) {
    if (seenNames.has(destinationName)) {
      throw new Error(`Cyclic named destination ${destinationName}`)
    }
    const target = named.get(destinationName)
    if (!target) throw new Error(`Named destination ${destinationName} is missing`)
    const nextNames = new Set(seenNames)
    nextNames.add(destinationName)
    const resolved = destinationArray(context, target, named, nextNames)
    return resolved ? { ...resolved, destinationName } : null
  }
  const resolved = resolve(context, value)
  if (resolved instanceof PDFArray) return { array: resolved, destinationName: null }
  if (resolved instanceof PDFDict) {
    const nested = destinationArray(context, resolved.get(name('D')), named, seenNames)
    return nested
  }
  return null
}

function resolveDestination(
  doc: PDFDocument,
  value: PDFObject | undefined,
  currentPage: PageProvenance,
  pages: Map<string, number>,
  named: Map<string, PDFObject>
): ResolvedDestination | null {
  if (value === undefined) return null
  const resolved = destinationArray(doc.context, value, named)
  if (!resolved || resolved.array.size() === 0) {
    throw new Error('Unreadable internal destination')
  }
  const target = resolved.array.get(0)
  if (!(target instanceof PDFRef)) throw new Error('Internal destination has no page reference')
  let targetPageIndex = pages.get(target.toString())
  if (targetPageIndex === undefined) {
    const copied = resolve(doc.context, target)
    const current =
      doc
        .getPages()
        .find((page) => {
          const provenance = readPageProvenance(doc.context, page)
          return (
            provenance?.sourceHash === currentPage.sourceHash &&
            provenance.pageIndex === currentPage.pageIndex
          )
        })?.node ?? doc.getPage(currentPage.pageIndex).node
    if (
      copied instanceof PDFDict &&
      asName(doc.context, copied.get(name('Type'))) === 'Page' &&
      ['Annots', 'MediaBox', 'CropBox', 'Rotate'].every((key) => {
        const currentValue = current.get(name(key))
        const copiedValue = copied.get(name(key))
        return currentValue === undefined && copiedValue === undefined
          ? true
          : currentValue !== undefined &&
              copiedValue !== undefined &&
              currentValue.toString() === copiedValue.toString()
      })
    ) {
      targetPageIndex = currentPage.pageIndex
    }
  }
  if (targetPageIndex === undefined) throw new Error('Internal destination target is missing')
  const tail = Array.from({ length: resolved.array.size() - 1 }, (_, index) =>
    encodeTailValue(doc.context, resolved.array.get(index + 1))
  )
  return {
    sourceHash: currentPage.sourceHash,
    pageIndex: targetPageIndex,
    tail,
    destinationName: resolved.destinationName
  }
}

function destinationForContainer(
  doc: PDFDocument,
  container: PDFDict,
  key: PDFName,
  currentPage: PageProvenance,
  pages: Map<string, number>,
  named: Map<string, PDFObject>
): ResolvedDestination | null {
  const inherited = readDestinationProvenance(doc.context, container)
  if (inherited) return { ...inherited, destinationName: textValue(doc.context, container.get(key)) }
  return resolveDestination(doc, container.get(key), currentPage, pages, named)
}

export function semanticDestination(
  doc: PDFDocument,
  container: PDFDict,
  key: PDFName,
  currentPageIndex: number
): SemanticDestination | null {
  const currentPage =
    readPageProvenance(doc.context, doc.getPage(currentPageIndex)) ??
    ({
      sourceHash: '0'.repeat(64),
      pageIndex: currentPageIndex
    } satisfies PageProvenance)
  const pages = pageByRef(doc)
  const named = namedDestinationEntries(doc)
  const provenance = readDestinationProvenance(doc.context, container)
  if (provenance) {
    try {
      const actual = resolveDestination(
        doc,
        container.get(key),
        currentPage,
        pages,
        named
      )
      if (actual) {
        const actualPageIndex =
          actual.pageIndex === currentPageIndex ? currentPage.pageIndex : actual.pageIndex
        if (
          actualPageIndex !== provenance.pageIndex ||
          JSON.stringify(actual.tail) !== JSON.stringify(provenance.tail)
        ) {
          throw new Error('Candidate destination differs from its preserved provenance')
        }
      }
    } catch (error) {
      if (provenance.pageIndex === currentPage.pageIndex) throw error
      // A one-page candidate cannot resolve a genuine cross-page target until document export.
    }
    return {
      pageIndex: provenance.pageIndex,
      tail: provenance.tail
    }
  }
  const destination = resolveDestination(doc, container.get(key), currentPage, pages, named)
  return destination
    ? {
        pageIndex: destination.pageIndex,
        tail: destination.tail
      }
    : null
}

function pairedActions(
  sourceDoc: PDFDocument,
  sourceValue: PDFObject | undefined,
  candidateDoc: PDFDocument,
  candidateValue: PDFObject | undefined,
  currentPage: PageProvenance,
  pages: Map<string, number>,
  named: Map<string, PDFObject>,
  selfNames: Map<string, DestinationProvenance>,
  seen: Set<PDFDict>
): void {
  const sourceAction = asDict(sourceDoc.context, sourceValue)
  const candidateAction = asDict(candidateDoc.context, candidateValue)
  if (!sourceAction || !candidateAction || seen.has(sourceAction)) return
  seen.add(sourceAction)
  if (asName(sourceDoc.context, sourceAction.get(name('S'))) === 'GoTo') {
    const destination = destinationForContainer(
      sourceDoc,
      sourceAction,
      name('D'),
      currentPage,
      pages,
      named
    )
    if (destination) {
      setDestinationProvenance(candidateDoc.context, candidateAction, destination)
      if (destination.destinationName && destination.pageIndex === currentPage.pageIndex) {
        selfNames.set(destination.destinationName, destination)
      }
    }
  }

  const sourceNext = resolve(sourceDoc.context, sourceAction.get(name('Next')))
  const candidateNext = resolve(candidateDoc.context, candidateAction.get(name('Next')))
  if (sourceNext instanceof PDFArray && candidateNext instanceof PDFArray) {
    const count = Math.min(sourceNext.size(), candidateNext.size())
    for (let index = 0; index < count; index++) {
      pairedActions(
        sourceDoc,
        sourceNext.get(index),
        candidateDoc,
        candidateNext.get(index),
        currentPage,
        pages,
        named,
        selfNames,
        seen
      )
    }
  } else {
    pairedActions(
      sourceDoc,
      sourceNext,
      candidateDoc,
      candidateNext,
      currentPage,
      pages,
      named,
      selfNames,
      seen
    )
  }
}

function pairedAdditionalActions(
  sourceDoc: PDFDocument,
  sourceValue: PDFObject | undefined,
  candidateDoc: PDFDocument,
  candidateValue: PDFObject | undefined,
  currentPage: PageProvenance,
  pages: Map<string, number>,
  named: Map<string, PDFObject>,
  selfNames: Map<string, DestinationProvenance>,
  seen: Set<PDFDict>
): void {
  const source = asDict(sourceDoc.context, sourceValue)
  const candidate = asDict(candidateDoc.context, candidateValue)
  if (!source || !candidate) return
  for (const [key, value] of source.entries()) {
    pairedActions(
      sourceDoc,
      value,
      candidateDoc,
      candidate.get(key),
      currentPage,
      pages,
      named,
      selfNames,
      seen
    )
  }
}

function registerSelfNamedDestinations(
  doc: PDFDocument,
  page: PDFPage,
  destinations: Map<string, DestinationProvenance>
): void {
  if (destinations.size === 0) return
  const values: PDFObject[] = []
  for (const [destinationName, destination] of [...destinations].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )) {
    values.push(PDFHexString.fromText(destinationName))
    values.push(
      doc.context.obj([
        page.ref,
        ...destination.tail.map((value) => decodeTailValue(doc.context, value))
      ])
    )
  }
  doc.catalog.set(
    name('Names'),
    doc.context.obj({
      Dests: doc.context.obj({
        Names: doc.context.obj(values)
      })
    })
  )
}

export async function preserveCandidateNavigation(input: {
  sourceDoc: PDFDocument
  sourceBytes: Uint8Array
  sourcePageIndex: number
  candidateDoc: PDFDocument
}): Promise<void> {
  const sourcePage = input.sourceDoc.getPage(input.sourcePageIndex)
  const candidatePage = input.candidateDoc.getPage(0)
  const currentPage =
    readPageProvenance(input.sourceDoc.context, sourcePage) ??
    ({
      sourceHash: await sha256(input.sourceBytes),
      pageIndex: input.sourcePageIndex
    } satisfies PageProvenance)
  setPageProvenance(input.candidateDoc.context, candidatePage, currentPage)

  const sourceAnnotations = sourcePage.node.Annots()
  const candidateAnnotations = candidatePage.node.Annots()
  if (!sourceAnnotations && !candidateAnnotations) return
  if (
    !sourceAnnotations ||
    !candidateAnnotations ||
    sourceAnnotations.size() !== candidateAnnotations.size()
  ) {
    throw new Error('Candidate annotation structure changed before navigation preservation')
  }

  const pages = pageByRef(input.sourceDoc)
  const named = namedDestinationEntries(input.sourceDoc)
  const selfNames = new Map<string, DestinationProvenance>()
  const seenActions = new Set<PDFDict>()
  for (let index = 0; index < sourceAnnotations.size(); index++) {
    const sourceAnnotation = asDict(input.sourceDoc.context, sourceAnnotations.get(index))
    const candidateAnnotation = asDict(input.candidateDoc.context, candidateAnnotations.get(index))
    if (!sourceAnnotation || !candidateAnnotation) continue

    const destination = destinationForContainer(
      input.sourceDoc,
      sourceAnnotation,
      name('Dest'),
      currentPage,
      pages,
      named
    )
    if (destination) {
      setDestinationProvenance(input.candidateDoc.context, candidateAnnotation, destination)
      if (destination.destinationName && destination.pageIndex === currentPage.pageIndex) {
        selfNames.set(destination.destinationName, destination)
      }
    }
    pairedActions(
      input.sourceDoc,
      sourceAnnotation.get(name('A')),
      input.candidateDoc,
      candidateAnnotation.get(name('A')),
      currentPage,
      pages,
      named,
      selfNames,
      seenActions
    )
    pairedAdditionalActions(
      input.sourceDoc,
      sourceAnnotation.get(name('AA')),
      input.candidateDoc,
      candidateAnnotation.get(name('AA')),
      currentPage,
      pages,
      named,
      selfNames,
      seenActions
    )
  }
  registerSelfNamedDestinations(input.candidateDoc, candidatePage, selfNames)
}

function provenanceKey(provenance: PageProvenance): string {
  return `${provenance.sourceHash}:${provenance.pageIndex}`
}

function remappedDestination(
  context: PDFContext,
  page: PDFPage,
  currentPage: PageProvenance,
  provenance: DestinationProvenance,
  targets: Map<string, PDFPage[]>
): PDFArray {
  const candidates = targets.get(provenanceKey(provenance)) ?? []
  const currentIsTarget = provenanceKey(provenance) === provenanceKey(currentPage)
  const target = currentIsTarget ? page : candidates.length === 1 ? candidates[0] : undefined
  if (!target) {
    const condition = candidates.length === 0 ? 'missing' : 'ambiguous'
    throw new Error(
      `PDFx destination target is ${condition}: ${provenance.sourceHash}:${provenance.pageIndex}`
    )
  }
  return context.obj([
    target.ref,
    ...provenance.tail.map((value) => decodeTailValue(context, value))
  ])
}

function remapAction(
  context: PDFContext,
  value: PDFObject | undefined,
  page: PDFPage,
  currentPage: PageProvenance,
  targets: Map<string, PDFPage[]>,
  seen: Set<PDFDict>
): void {
  const action = asDict(context, value)
  if (!action || seen.has(action)) return
  seen.add(action)
  const provenance = readDestinationProvenance(context, action)
  if (provenance) {
    if (!action.has(name('D'))) throw new Error('PDFx action destination is missing')
    action.set(name('D'), remappedDestination(context, page, currentPage, provenance, targets))
    action.delete(DESTINATION_PROVENANCE)
  }
  const next = resolve(context, action.get(name('Next')))
  if (next instanceof PDFArray) {
    for (let index = 0; index < next.size(); index++) {
      remapAction(context, next.get(index), page, currentPage, targets, seen)
    }
  } else {
    remapAction(context, next, page, currentPage, targets, seen)
  }
}

function remapAdditionalActions(
  context: PDFContext,
  value: PDFObject | undefined,
  page: PDFPage,
  currentPage: PageProvenance,
  targets: Map<string, PDFPage[]>,
  seen: Set<PDFDict>
): void {
  const actions = asDict(context, value)
  if (!actions) return
  for (const [, action] of actions.entries()) {
    remapAction(context, action, page, currentPage, targets, seen)
  }
}

export function remapExportNavigation(doc: PDFDocument): void {
  const context = doc.context
  const pages = doc.getPages()
  const targets = new Map<string, PDFPage[]>()
  for (const page of pages) {
    const provenance = readPageProvenance(context, page)
    if (!provenance) continue
    const key = provenanceKey(provenance)
    const matches = targets.get(key) ?? []
    matches.push(page)
    targets.set(key, matches)
  }

  for (const page of pages) {
    const currentPage = readPageProvenance(context, page)
    if (!currentPage) continue
    const annotations = page.node.Annots()
    if (annotations) {
      const seenActions = new Set<PDFDict>()
      for (let index = 0; index < annotations.size(); index++) {
        const annotation = asDict(context, annotations.get(index))
        if (!annotation) continue
        const provenance = readDestinationProvenance(context, annotation)
        if (provenance) {
          if (!annotation.has(name('Dest'))) {
            throw new Error('PDFx annotation destination is missing')
          }
          annotation.set(
            name('Dest'),
            remappedDestination(context, page, currentPage, provenance, targets)
          )
          annotation.delete(DESTINATION_PROVENANCE)
        }
        remapAction(
          context,
          annotation.get(name('A')),
          page,
          currentPage,
          targets,
          seenActions
        )
        remapAdditionalActions(
          context,
          annotation.get(name('AA')),
          page,
          currentPage,
          targets,
          seenActions
        )
      }
    }
    page.node.delete(PAGE_PROVENANCE)
  }
}
