import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFObjectCopier,
  PDFRawStream,
  PDFRef,
  PDFString,
  decodePDFRawStream
} from 'pdf-lib'
import type { PDFContext, PDFObject, PDFPage } from 'pdf-lib'
import { sha256 } from '../translation/hash'
import { MANIFEST_DESCRIPTION, MANIFEST_NAME, PDFX_VERSION } from './constants'
import { asArray, asDict, asName, asNumber, resolve } from './redact/lookup'

const name = PDFName.of.bind(PDFName)
const PAGE_PROVENANCE = name('PDFxPageProvenance')
const DESTINATION_PROVENANCE = name('PDFxDestinationProvenance')
const PRESERVED_CATALOG_NAME_BRANCHES = new Set(['EmbeddedFiles'])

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
  rawFingerprint?: string
}

export interface SemanticDestination {
  sourceHash: string
  pageIndex: number
  tail: DestinationTailValue[]
}

export interface SemanticDestinationOptions {
  currentPage: PageProvenance
  trustProvenance: boolean
}

interface ResolvedDestination extends DestinationProvenance {
  destinationName: string | null
}

type NamedDestinationRegistry = 'legacy' | 'nametree'

interface NamedDestinationDefinition {
  destinationName: string
  registry: NamedDestinationRegistry
  value: PDFObject
}

interface CatalogNameEntry {
  label: string
  value: PDFObject
}

const textValue = (context: PDFContext, value: PDFObject | undefined): string | null => {
  const resolved = resolve(context, value)
  if (resolved instanceof PDFString || resolved instanceof PDFHexString) {
    return resolved.decodeText()
  }
  if (resolved instanceof PDFName) return resolved.decodeText()
  return null
}

const DESTINATION_FINGERPRINT_MAX_DEPTH = 64
const DESTINATION_FINGERPRINT_MAX_NODES = 2048
const PAGE_DESTINATION_KEYS = [
  'Type',
  'Parent',
  'MediaBox',
  'CropBox',
  'BleedBox',
  'TrimBox',
  'ArtBox',
  'Rotate',
  'Annots',
  'PDFxPageProvenance'
] as const

function destinationFingerprint(context: PDFContext, value: PDFObject | undefined): string {
  const references = new Map<string, number>()
  const objects = new Map<PDFObject, number>()
  let nodes = 0

  const reserve = (): number => {
    nodes += 1
    if (nodes > DESTINATION_FINGERPRINT_MAX_NODES) {
      throw new Error('Destination graph exceeds the fingerprint node limit')
    }
    return nodes
  }
  const rawValue = (candidate: PDFObject | undefined): unknown =>
    candidate
      ? {
          type: candidate.constructor.name,
          value: candidate.toString()
        }
      : null
  const visit = (candidate: PDFObject | undefined, depth: number): unknown => {
    if (depth > DESTINATION_FINGERPRINT_MAX_DEPTH) {
      throw new Error('Destination graph exceeds the fingerprint depth limit')
    }
    if (!candidate) return null
    if (candidate instanceof PDFRef) {
      const reference = candidate.toString()
      const previous = references.get(reference)
      if (previous !== undefined) return { reference, cycle: previous }
      const id = reserve()
      references.set(reference, id)
      return {
        id,
        reference,
        target: visit(context.lookup(candidate), depth + 1)
      }
    }
    if (
      candidate instanceof PDFBool ||
      candidate instanceof PDFNumber ||
      candidate instanceof PDFName ||
      candidate instanceof PDFString ||
      candidate instanceof PDFHexString
    ) {
      reserve()
      return rawValue(candidate)
    }
    if (candidate === PDFNull) {
      reserve()
      return null
    }
    const previous = objects.get(candidate)
    if (previous !== undefined) return { cycle: previous }
    const id = reserve()
    objects.set(candidate, id)
    if (candidate instanceof PDFArray) {
      return {
        id,
        array: Array.from({ length: candidate.size() }, (_, index) =>
          visit(candidate.get(index), depth + 1)
        )
      }
    }
    if (candidate instanceof PDFRawStream) {
      const contents = candidate.getContents()
      if (contents.length > 4096) {
        throw new Error('Destination stream exceeds the fingerprint byte limit')
      }
      return {
        id,
        stream: Array.from(contents),
        dictionary: visit(candidate.dict, depth + 1)
      }
    }
    if (candidate instanceof PDFDict) {
      const pageLike =
        asName(context, candidate.get(name('Type'))) === 'Page' ||
        PAGE_DESTINATION_KEYS.some((key) => key !== 'Type' && candidate.has(name(key)))
      if (pageLike) {
        return {
          id,
          page: PAGE_DESTINATION_KEYS.map((key) => [
            key,
            key === 'Parent' || key === 'Annots'
              ? rawValue(candidate.get(name(key)))
              : visit(candidate.get(name(key)), depth + 1)
          ])
        }
      }
      return {
        id,
        dictionary: [...candidate.entries()]
          .filter(([key]) => {
            const decoded = key.decodeText()
            return decoded !== 'PDFxDestinationProvenance' && decoded !== 'PDFxPageProvenance'
          })
          .map(([key, nested]) => [key.decodeText(), nested] as const)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([key, nested]) => [key, visit(nested, depth + 1)])
      }
    }
    return {
      id,
      value: rawValue(candidate)
    }
  }

  return JSON.stringify(visit(value, 0))
}

function provenanceDict(context: PDFContext, value: PDFObject | undefined): PDFDict | undefined {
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

export function readPageProvenance(context: PDFContext, page: PDFPage): PageProvenance | null {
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
  const rawFingerprint = textValue(context, dict.get(name('RawFingerprint')))
  if (!rawFingerprint) throw new Error('Malformed PDFx destination fingerprint')
  return {
    sourceHash: readHash(context, dict),
    pageIndex: readPageIndex(context, dict),
    tail,
    rawFingerprint
  }
}

function setDestinationProvenance(
  context: PDFContext,
  container: PDFDict,
  key: PDFName,
  provenance: DestinationProvenance
): void {
  container.set(
    DESTINATION_PROVENANCE,
    context.obj({
      SourceHash: PDFHexString.fromText(provenance.sourceHash),
      PageIndex: provenance.pageIndex,
      Tail: PDFHexString.fromText(JSON.stringify(provenance.tail)),
      RawFingerprint: PDFHexString.fromText(destinationFingerprint(context, container.get(key)))
    })
  )
}

function trustedDestinationProvenance(
  context: PDFContext,
  container: PDFDict,
  key: PDFName
): DestinationProvenance | null {
  const provenance = readDestinationProvenance(context, container)
  if (!provenance) return null
  if (provenance.rawFingerprint !== destinationFingerprint(context, container.get(key))) {
    throw new Error('Candidate raw destination differs from its preserved provenance')
  }
  return provenance
}

function pageByRef(doc: PDFDocument): Map<string, number> {
  return new Map(doc.getPages().map((page, index) => [page.ref.toString(), index]))
}

function namedDestinationDefinitions(doc: PDFDocument): NamedDestinationDefinition[] {
  const context = doc.context
  const entries: NamedDestinationDefinition[] = []
  const legacy = asDict(context, doc.catalog.get(name('Dests')))
  if (legacy) {
    for (const [key, value] of legacy.entries()) {
      entries.push({
        destinationName: key.decodeText(),
        registry: 'legacy',
        value
      })
    }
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
        if (key !== null) {
          entries.push({
            destinationName: key,
            registry: 'nametree',
            value: values.get(index + 1)
          })
        }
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

function namedDestinationEntries(doc: PDFDocument): Map<string, PDFObject> {
  const entries = new Map<string, PDFObject>()
  for (const definition of namedDestinationDefinitions(doc)) {
    const previous = entries.get(definition.destinationName)
    if (previous && previous.toString() !== definition.value.toString()) {
      throw new Error(`Named destination ${definition.destinationName} has conflicting definitions`)
    }
    entries.set(definition.destinationName, definition.value)
  }
  return entries
}

function catalogNameEntries(context: PDFContext, root: PDFDict): CatalogNameEntry[] {
  const entries: CatalogNameEntry[] = []
  const pending = [root]
  const seen = new Set<PDFDict>()
  while (pending.length > 0) {
    const node = pending.pop() as PDFDict
    if (seen.has(node)) continue
    seen.add(node)
    const values = asArray(context, node.get(name('Names')))
    if (values) {
      for (let index = 0; index + 1 < values.size(); index += 2) {
        const label = textValue(context, values.get(index))
        if (label !== null) entries.push({ label, value: values.get(index + 1) })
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

function fileSpecNames(context: PDFContext, attachment: PDFObject): string[] {
  const fileSpec = asDict(context, attachment)
  if (!fileSpec) return []
  return [textValue(context, fileSpec.get(name('UF'))), textValue(context, fileSpec.get(name('F')))]
    .filter((value): value is string => value !== null)
    .filter((value, index, values) => values.indexOf(value) === index)
}

function isGeneratedPdfxManifest(sourceDoc: PDFDocument, attachment: PDFObject): boolean {
  if (
    sourceDoc.getTitle() === undefined ||
    !sourceDoc.getKeywords()?.split(/\s+/u).includes('PDFX')
  ) {
    return false
  }
  const context = sourceDoc.context
  const fileSpec = asDict(context, attachment)
  const attachmentNames = fileSpecNames(context, attachment)
  if (
    !fileSpec ||
    asName(context, fileSpec.get(name('Type'))) !== 'Filespec' ||
    attachmentNames.length === 0 ||
    attachmentNames.some((attachmentName) => attachmentName !== MANIFEST_NAME) ||
    textValue(context, fileSpec.get(name('Desc'))) !== MANIFEST_DESCRIPTION
  ) {
    return false
  }
  const embeddedFiles = asDict(context, fileSpec.get(name('EF')))
  const stream = embeddedFiles
    ? resolve(context, embeddedFiles.get(name('UF')) ?? embeddedFiles.get(name('F')))
    : undefined
  if (
    !(stream instanceof PDFRawStream) ||
    asName(context, stream.dict.get(name('Type'))) !== 'EmbeddedFile' ||
    asName(context, stream.dict.get(name('Subtype'))) !== 'application/json'
  ) {
    return false
  }

  try {
    const bytes = decodePDFRawStream(stream).decode()
    if (bytes.length > 1024 * 1024) return false
    const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false
    const record = manifest as Record<string, unknown>
    if (
      JSON.stringify(Object.keys(record).sort()) !==
        JSON.stringify(['documents', 'pdfx', 'title']) ||
      record.pdfx !== PDFX_VERSION ||
      record.title !== sourceDoc.getTitle() ||
      !Array.isArray(record.documents)
    ) {
      return false
    }
    let pages = 0
    for (const document of record.documents) {
      if (!document || typeof document !== 'object' || Array.isArray(document)) return false
      const item = document as Record<string, unknown>
      if (
        JSON.stringify(Object.keys(item).sort()) !== JSON.stringify(['name', 'pages']) ||
        typeof item.name !== 'string' ||
        !Number.isInteger(item.pages) ||
        (item.pages as number) <= 0
      ) {
        return false
      }
      pages += item.pages as number
    }
    return pages === sourceDoc.getPageCount()
  } catch {
    return false
  }
}

export function hasEmbeddedFileName(doc: PDFDocument, fileName: string): boolean {
  const names = asDict(doc.context, doc.catalog.get(name('Names')))
  const root = names ? asDict(doc.context, names.get(name('EmbeddedFiles'))) : undefined
  return root
    ? catalogNameEntries(doc.context, root).some(
        (entry) =>
          entry.label === fileName || fileSpecNames(doc.context, entry.value).includes(fileName)
      )
    : false
}

function objectGraphFingerprint(context: PDFContext, value: PDFObject): string {
  const seen = new Map<PDFObject, number>()
  const visit = (candidate: PDFObject | undefined): unknown => {
    const resolved = resolve(context, candidate)
    if (!resolved) return null
    if (
      resolved instanceof PDFBool ||
      resolved instanceof PDFNumber ||
      resolved instanceof PDFName ||
      resolved instanceof PDFString ||
      resolved instanceof PDFHexString
    ) {
      return [resolved.constructor.name, resolved.toString()]
    }
    if (resolved === PDFNull) return null
    const previous = seen.get(resolved)
    if (previous !== undefined) return { reference: previous }
    const id = seen.size
    seen.set(resolved, id)
    if (resolved instanceof PDFRawStream) {
      return {
        id,
        stream: Array.from(resolved.getContents()),
        dictionary: visit(resolved.dict)
      }
    }
    if (resolved instanceof PDFArray) {
      return {
        id,
        array: Array.from({ length: resolved.size() }, (_, index) => visit(resolved.get(index)))
      }
    }
    if (resolved instanceof PDFDict) {
      return {
        id,
        dictionary: [...resolved.entries()]
          .map(([key, nested]) => [key.decodeText(), nested] as const)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([key, nested]) => [key, visit(nested)])
      }
    }
    return [resolved.constructor.name, resolved.toString()]
  }
  return JSON.stringify(visit(value))
}

function preserveCatalogNameBranches(
  sourceDoc: PDFDocument,
  candidateDoc: PDFDocument,
  omitGeneratedPdfxManifest: boolean
): void {
  const sourceNames = asDict(sourceDoc.context, sourceDoc.catalog.get(name('Names')))
  if (!sourceNames) return
  const candidateNames =
    asDict(candidateDoc.context, candidateDoc.catalog.get(name('Names'))) ??
    candidateDoc.context.obj({})
  const copier = PDFObjectCopier.for(sourceDoc.context, candidateDoc.context)

  for (const [branchName, sourceValue] of sourceNames.entries()) {
    const decodedBranchName = branchName.decodeText()
    if (decodedBranchName === 'Dests') continue
    if (!PRESERVED_CATALOG_NAME_BRANCHES.has(decodedBranchName)) continue
    const sourceRoot = asDict(sourceDoc.context, sourceValue)
    const candidateRoot = asDict(candidateDoc.context, candidateNames.get(branchName))
    if (!sourceRoot) {
      const copied = copier.copy(sourceValue)
      const existing = candidateNames.get(branchName)
      if (
        existing &&
        objectGraphFingerprint(candidateDoc.context, existing) !==
          objectGraphFingerprint(candidateDoc.context, copied)
      ) {
        throw new Error(`Catalog name branch /${branchName.decodeText()} conflicts`)
      }
      candidateNames.set(branchName, copied)
      continue
    }

    const allSourceEntries = catalogNameEntries(sourceDoc.context, sourceRoot)
    const sourceEntries = allSourceEntries.filter(
      (entry) =>
        !(
          omitGeneratedPdfxManifest &&
          decodedBranchName === 'EmbeddedFiles' &&
          entry.label === MANIFEST_NAME &&
          isGeneratedPdfxManifest(sourceDoc, entry.value)
        )
    )
    if (allSourceEntries.length === 0) {
      const copied = copier.copy(sourceValue)
      const existing = candidateNames.get(branchName)
      if (
        existing &&
        objectGraphFingerprint(candidateDoc.context, existing) !==
          objectGraphFingerprint(candidateDoc.context, copied)
      ) {
        throw new Error(`Catalog name branch /${branchName.decodeText()} conflicts`)
      }
      candidateNames.set(branchName, copied)
      continue
    }
    if (sourceEntries.length === 0) continue

    const merged = new Map<string, { value: PDFObject; fingerprint: string }>()
    if (candidateRoot) {
      for (const entry of catalogNameEntries(candidateDoc.context, candidateRoot)) {
        merged.set(entry.label, {
          value: entry.value,
          fingerprint: objectGraphFingerprint(candidateDoc.context, entry.value)
        })
      }
    }
    for (const entry of sourceEntries) {
      const fingerprint = objectGraphFingerprint(sourceDoc.context, entry.value)
      const previous = merged.get(entry.label)
      if (previous && previous.fingerprint !== fingerprint) {
        throw new Error(`Catalog name /${branchName.decodeText()} entry ${entry.label} conflicts`)
      }
      if (!previous) {
        merged.set(entry.label, {
          value: copier.copy(entry.value),
          fingerprint
        })
      }
    }
    const values: PDFObject[] = []
    for (const [label, entry] of [...merged].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      values.push(PDFHexString.fromText(label), entry.value)
    }
    candidateNames.set(
      branchName,
      candidateDoc.context.obj({ Names: candidateDoc.context.obj(values) })
    )
  }
  candidateDoc.catalog.set(name('Names'), candidateNames)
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
      doc.getPages().find((page) => {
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
  named: Map<string, PDFObject>,
  trustProvenance: boolean
): ResolvedDestination | null {
  const inherited = trustProvenance
    ? trustedDestinationProvenance(doc.context, container, key)
    : null
  if (inherited)
    return { ...inherited, destinationName: textValue(doc.context, container.get(key)) }
  return resolveDestination(doc, container.get(key), currentPage, pages, named)
}

export function semanticDestination(
  doc: PDFDocument,
  container: PDFDict,
  key: PDFName,
  currentPageIndex: number,
  options: SemanticDestinationOptions
): SemanticDestination | null {
  const currentPage = options.currentPage
  const pages = pageByRef(doc)
  const named = namedDestinationEntries(doc)
  const provenance = options.trustProvenance
    ? trustedDestinationProvenance(doc.context, container, key)
    : null
  if (provenance) {
    let actual: ResolvedDestination | null
    try {
      actual = resolveDestination(doc, container.get(key), currentPage, pages, named)
    } catch (error) {
      if (provenance.pageIndex === currentPage.pageIndex) throw error
      // A one-page candidate cannot resolve a genuine cross-page target until document export.
      actual = null
    }
    if (
      actual &&
      provenance.pageIndex !== currentPage.pageIndex &&
      actual.pageIndex === currentPage.pageIndex &&
      actual.destinationName === null
    ) {
      // pdf-lib can copy a cross-page target as a detached Page dictionary that resembles the
      // current page. Its attested raw graph is unchanged, so defer that direct target to export.
      actual = null
    }
    if (actual) {
      const actualPageIndex =
        actual.pageIndex === currentPageIndex ? currentPage.pageIndex : actual.pageIndex
      if (
        actual.sourceHash !== provenance.sourceHash ||
        actualPageIndex !== provenance.pageIndex ||
        JSON.stringify(actual.tail) !== JSON.stringify(provenance.tail)
      ) {
        throw new Error('Candidate destination differs from its preserved provenance')
      }
    }
    return {
      sourceHash: provenance.sourceHash,
      pageIndex: provenance.pageIndex,
      tail: provenance.tail
    }
  }
  const destination = resolveDestination(doc, container.get(key), currentPage, pages, named)
  return destination
    ? {
        sourceHash: destination.sourceHash,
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
  trustSourceProvenance: boolean,
  seen: Set<PDFDict>
): void {
  const sourceAction = asDict(sourceDoc.context, sourceValue)
  const candidateAction = asDict(candidateDoc.context, candidateValue)
  if (!sourceAction || !candidateAction || seen.has(sourceAction)) return
  seen.add(sourceAction)
  candidateAction.delete(DESTINATION_PROVENANCE)
  if (asName(sourceDoc.context, sourceAction.get(name('S'))) === 'GoTo') {
    const destination = destinationForContainer(
      sourceDoc,
      sourceAction,
      name('D'),
      currentPage,
      pages,
      named,
      trustSourceProvenance
    )
    if (destination) {
      setDestinationProvenance(candidateDoc.context, candidateAction, name('D'), destination)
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
        trustSourceProvenance,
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
      trustSourceProvenance,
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
  trustSourceProvenance: boolean,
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
      trustSourceProvenance,
      seen
    )
  }
}

interface NamedDestinationRegistration {
  destinationName: string
  registry: NamedDestinationRegistry
  provenance: DestinationProvenance
}

function destinationArrayForPage(
  doc: PDFDocument,
  page: PDFPage,
  provenance: DestinationProvenance
): PDFArray {
  return doc.context.obj([
    page.ref,
    ...provenance.tail.map((value) => decodeTailValue(doc.context, value))
  ])
}

function assertCompatibleNamedDestination(
  destinationName: string,
  previous: PDFObject | undefined,
  next: PDFObject
): void {
  if (previous && previous.toString() !== next.toString()) {
    throw new Error(`Named destination ${destinationName} has conflicting exported targets`)
  }
}

function registerNamedDestinations(
  doc: PDFDocument,
  page: PDFPage,
  registrations: NamedDestinationRegistration[]
): void {
  if (registrations.length === 0) return
  const legacy = asDict(doc.context, doc.catalog.get(name('Dests'))) ?? doc.context.obj({})
  const nameTree = new Map<string, PDFObject>()
  for (const definition of namedDestinationDefinitions(doc)) {
    if (definition.registry === 'nametree') {
      nameTree.set(definition.destinationName, definition.value)
    }
  }

  for (const registration of registrations) {
    const destination = destinationArrayForPage(doc, page, registration.provenance)
    if (registration.registry === 'legacy') {
      const key = name(registration.destinationName)
      assertCompatibleNamedDestination(registration.destinationName, legacy.get(key), destination)
      legacy.set(key, destination)
    } else {
      assertCompatibleNamedDestination(
        registration.destinationName,
        nameTree.get(registration.destinationName),
        destination
      )
      nameTree.set(registration.destinationName, destination)
    }
  }

  if (legacy.entries().length > 0) doc.catalog.set(name('Dests'), legacy)
  if (nameTree.size > 0) {
    const values: PDFObject[] = []
    for (const [destinationName, destination] of [...nameTree].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      values.push(PDFHexString.fromText(destinationName), destination)
    }
    const names = asDict(doc.context, doc.catalog.get(name('Names'))) ?? doc.context.obj({})
    names.set(
      name('Dests'),
      doc.context.obj({
        Names: doc.context.obj(values)
      })
    )
    doc.catalog.set(name('Names'), names)
  }
}

export async function preserveCandidateNavigation(input: {
  sourceDoc: PDFDocument
  sourceBytes: Uint8Array
  sourceHash?: string
  sourcePageIndex: number
  sourceNavigationTrusted?: boolean
  candidateDoc: PDFDocument
  candidatePageIndex?: number
  omitGeneratedPdfxManifest?: boolean
}): Promise<void> {
  const sourcePage = input.sourceDoc.getPage(input.sourcePageIndex)
  const candidatePage = input.candidateDoc.getPage(input.candidatePageIndex ?? 0)
  const sourceNavigationTrusted = input.sourceNavigationTrusted === true
  const currentPage = sourceNavigationTrusted
    ? readPageProvenance(input.sourceDoc.context, sourcePage)
    : {
        sourceHash: input.sourceHash ?? (await sha256(input.sourceBytes)),
        pageIndex: input.sourcePageIndex
      }
  if (!currentPage) {
    throw new Error('Trusted PDFx navigation page provenance is missing')
  }
  setPageProvenance(input.candidateDoc.context, candidatePage, currentPage)

  const sourceAnnotations = sourcePage.node.Annots()
  const candidateAnnotations = candidatePage.node.Annots()
  if (
    (sourceAnnotations === undefined) !== (candidateAnnotations === undefined) ||
    (sourceAnnotations &&
      candidateAnnotations &&
      sourceAnnotations.size() !== candidateAnnotations.size())
  ) {
    throw new Error('Candidate annotation structure changed before navigation preservation')
  }

  const pages = pageByRef(input.sourceDoc)
  const named = namedDestinationEntries(input.sourceDoc)
  const seenActions = new Set<PDFDict>()
  for (let index = 0; index < (sourceAnnotations?.size() ?? 0); index++) {
    if (!sourceAnnotations || !candidateAnnotations) break
    const sourceAnnotation = asDict(input.sourceDoc.context, sourceAnnotations.get(index))
    const candidateAnnotation = asDict(input.candidateDoc.context, candidateAnnotations.get(index))
    if (!sourceAnnotation || !candidateAnnotation) continue
    candidateAnnotation.delete(DESTINATION_PROVENANCE)

    const sourcePageAssociation = sourceAnnotation.get(name('P'))
    if (sourcePageAssociation === undefined) {
      candidateAnnotation.delete(name('P'))
    } else {
      const sourcePageRef =
        sourcePageAssociation instanceof PDFRef
          ? sourcePageAssociation
          : input.sourceDoc
              .getPages()
              .find((page) => page.node === resolve(input.sourceDoc.context, sourcePageAssociation))
              ?.ref
      if (!sourcePageRef || pages.get(sourcePageRef.toString()) !== input.sourcePageIndex) {
        throw new Error('Annotation page association does not match its source page')
      }
      candidateAnnotation.set(name('P'), candidatePage.ref)
    }

    const destination = destinationForContainer(
      input.sourceDoc,
      sourceAnnotation,
      name('Dest'),
      currentPage,
      pages,
      named,
      sourceNavigationTrusted
    )
    if (destination) {
      setDestinationProvenance(
        input.candidateDoc.context,
        candidateAnnotation,
        name('Dest'),
        destination
      )
    }
    pairedActions(
      input.sourceDoc,
      sourceAnnotation.get(name('A')),
      input.candidateDoc,
      candidateAnnotation.get(name('A')),
      currentPage,
      pages,
      named,
      sourceNavigationTrusted,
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
      sourceNavigationTrusted,
      seenActions
    )
  }
  pairedAdditionalActions(
    input.sourceDoc,
    sourcePage.node.get(name('AA')),
    input.candidateDoc,
    candidatePage.node.get(name('AA')),
    currentPage,
    pages,
    named,
    sourceNavigationTrusted,
    seenActions
  )

  const registrations: NamedDestinationRegistration[] = []
  for (const definition of namedDestinationDefinitions(input.sourceDoc)) {
    const destination = resolveDestination(
      input.sourceDoc,
      definition.value,
      currentPage,
      pages,
      named
    )
    if (!destination || destination.pageIndex !== input.sourcePageIndex) continue
    registrations.push({
      destinationName: definition.destinationName,
      registry: definition.registry,
      provenance: {
        sourceHash: currentPage.sourceHash,
        pageIndex: currentPage.pageIndex,
        tail: destination.tail
      }
    })
  }
  preserveCatalogNameBranches(
    input.sourceDoc,
    input.candidateDoc,
    input.omitGeneratedPdfxManifest === true
  )
  registerNamedDestinations(input.candidateDoc, candidatePage, registrations)
}

export async function pageHasInteractiveNavigation(
  bytes: Uint8Array,
  pageIndex: number
): Promise<boolean> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true })
  const page = doc.getPage(pageIndex)
  const annotations = page.node.Annots()
  if ((annotations?.size() ?? 0) > 0 || page.node.has(name('AA'))) return true
  const pages = pageByRef(doc)
  const named = namedDestinationEntries(doc)
  for (const definition of namedDestinationDefinitions(doc)) {
    const resolved = destinationArray(doc.context, definition.value, named)
    if (!resolved || resolved.array.size() === 0) {
      throw new Error(`Named destination ${definition.destinationName} is unreadable`)
    }
    const target = resolved.array.get(0)
    if (target instanceof PDFRef && pages.get(target.toString()) === pageIndex) return true
  }
  return false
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
  const provenance = trustedDestinationProvenance(context, action, name('D'))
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

function stripPrivateNavigationMarkers(doc: PDFDocument): void {
  const seen = new Set<PDFObject>()
  const visit = (value: PDFObject | undefined): void => {
    const resolved = resolve(doc.context, value)
    if (!resolved || seen.has(resolved)) return
    seen.add(resolved)
    if (resolved instanceof PDFRawStream) {
      visit(resolved.dict)
      return
    }
    if (resolved instanceof PDFArray) {
      for (let index = 0; index < resolved.size(); index++) visit(resolved.get(index))
      return
    }
    if (!(resolved instanceof PDFDict)) return
    resolved.delete(PAGE_PROVENANCE)
    resolved.delete(DESTINATION_PROVENANCE)
    for (const [, nested] of resolved.entries()) visit(nested)
  }

  visit(doc.catalog)
  for (const [, value] of doc.context.enumerateIndirectObjects()) visit(value)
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
    const seenActions = new Set<PDFDict>()
    if (annotations) {
      for (let index = 0; index < annotations.size(); index++) {
        const annotation = asDict(context, annotations.get(index))
        if (!annotation) continue
        const provenance = trustedDestinationProvenance(context, annotation, name('Dest'))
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
        remapAction(context, annotation.get(name('A')), page, currentPage, targets, seenActions)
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
    remapAdditionalActions(
      context,
      page.node.get(name('AA')),
      page,
      currentPage,
      targets,
      seenActions
    )
    page.node.delete(PAGE_PROVENANCE)
  }
  stripPrivateNavigationMarkers(doc)
}
