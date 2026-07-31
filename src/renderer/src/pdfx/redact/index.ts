import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib'
import type { PDFContext, PDFDict } from 'pdf-lib'
import type { Mark } from '../../edit/types'
import type { PageEntry } from '../../types'
import type { SourceExportPage } from '../format'
import { preserveCandidateNavigation } from '../navigation'
import { IDENTITY, multiply, normalizeRotation, visualRectToUser } from './geometry'
import type { Box, Matrix } from './geometry'
import { parseFonts } from './fonts'
import { asArray, asDict, asName, asNumber, resolve } from './lookup'
import { readContent } from './page-content'
import {
  annotsIntersect,
  collectHiddenProps,
  extGStateSetsFont,
  parseXObjects,
  stripHiddenProps
} from './page-resources'
import { scrubContent } from './scrub'
import type { RemovedGlyphInfo, ScrubOptions } from './scrub'

class Unsupported extends Error {}

const fail = (reason: string): never => {
  throw new Unsupported(reason)
}

const name = PDFName.of.bind(PDFName)
const MAX_FORM_DEPTH = 8
const ENCODING_KEYS = new Set(['Length', 'Filter', 'DecodeParms'])

type FormScrubResult = { ok: true; replacementName: string | null } | { ok: false; reason: string }

function formMatrix(context: PDFContext, stream: PDFRawStream): Matrix {
  const array = asArray(context, stream.dict.get(name('Matrix')))
  if (!array || array.size() !== 6) return IDENTITY
  const values: number[] = []
  for (let i = 0; i < 6; i++) {
    const value = asNumber(context, array.get(i))
    if (value === undefined) return IDENTITY
    values.push(value)
  }
  return values as Matrix
}

function nextFormName(xobjects: PDFDict): string {
  let index = 1
  while (xobjects.has(name(`PDFxForm${index}`))) index++
  return `PDFxForm${index}`
}

function cloneFormStream(
  context: PDFContext,
  source: PDFRawStream,
  content: Uint8Array
): PDFRawStream {
  const clone = context.flateStream(content)
  for (const [key, value] of source.dict.entries()) {
    if (!ENCODING_KEYS.has(key.decodeText())) clone.dict.set(key, value)
  }
  return clone
}

function scrubFormOccurrence(
  context: PDFContext,
  parentResources: PDFDict | undefined,
  formName: string,
  parentCtm: Matrix,
  rects: Box[],
  options: RedactPageOptions,
  onRemovedGlyph: (glyph: RemovedGlyphInfo) => void,
  depth: number
): FormScrubResult {
  if (depth > MAX_FORM_DEPTH) return { ok: false, reason: 'nested form depth exceeded' }
  const xobjects = parentResources
    ? asDict(context, parentResources.get(name('XObject')))
    : undefined
  if (!xobjects) return { ok: false, reason: `unreadable form xobject /${formName}` }
  const target = resolve(context, xobjects.get(name(formName)))
  if (
    !(target instanceof PDFRawStream) ||
    asName(context, target.dict.get(name('Subtype'))) !== 'Form'
  ) {
    return { ok: false, reason: `unreadable form xobject /${formName}` }
  }

  let content: Uint8Array
  try {
    content = decodePDFRawStream(target).decode()
  } catch {
    return { ok: false, reason: `unreadable form xobject /${formName}` }
  }
  const resources = asDict(context, target.dict.get(name('Resources'))) ?? parentResources
  if (extGStateSetsFont(context, resources)) {
    return { ok: false, reason: `form xobject /${formName} has ExtGState font` }
  }
  const result = scrubContent(content, {
    fonts: parseFonts(context, resources),
    xobjects: parseXObjects(context, resources),
    hiddenProps: collectHiddenProps(context, resources),
    rects,
    onRemovedGlyph,
    allowUnderlyingXObjects: options.mode === 'repaint',
    estimateUnmeasuredText: options.mode === 'repaint',
    initialCtm: multiply(formMatrix(context, target), parentCtm),
    scrubFormXObject: (nestedName, ctm, onNestedRemoved) =>
      scrubFormOccurrence(
        context,
        resources,
        nestedName,
        ctm,
        rects,
        options,
        onNestedRemoved,
        depth + 1
      )
  })
  if (!result.ok) return result
  if (result.removed === 0) return { ok: true, replacementName: null }

  stripHiddenProps(context, resources)
  const replacementName = nextFormName(xobjects)
  xobjects.set(
    name(replacementName),
    context.register(cloneFormStream(context, target, result.content))
  )
  return { ok: true, replacementName }
}

/**
 * 'redact' permanently removes what is under the rects and must never leave overlapping
 * artwork behind — that artwork can be the secret. 'repaint' deletes glyph bytes and draws
 * replacement text, so underlying artwork is the page background and has to survive.
 * Stated explicitly at every call site: defaulting this is how a redaction leak gets shipped.
 */
export type RedactMode = 'redact' | 'repaint'

export interface RedactPageOptions {
  mode: RedactMode
  allowAnnotations?: boolean
  onRemovedGlyph?: ScrubOptions['onRemovedGlyph']
}

export async function buildRedactedSourcePage(
  entry: PageEntry,
  marks: Mark[],
  filledBytes: Uint8Array | undefined,
  options: RedactPageOptions
): Promise<SourceExportPage | null> {
  try {
    return await attempt(entry, marks, filledBytes, options)
  } catch (error) {
    const reason = error instanceof Unsupported ? error.message : String(error)
    console.warn(`[pdfx] surgical redaction fell back to raster: ${reason}`)
    return null
  }
}

async function attempt(
  entry: PageEntry,
  marks: Mark[],
  filledBytes: Uint8Array | undefined,
  options: RedactPageOptions
): Promise<SourceExportPage | null> {
  const source = await PDFDocument.load(filledBytes ?? entry.source.bytes, {
    ignoreEncryption: true
  })
  const temp = await PDFDocument.create()
  const [page] = await temp.copyPages(source, [entry.pageIndex])
  temp.addPage(page)
  await preserveCandidateNavigation({
    sourceDoc: source,
    sourceBytes: filledBytes ?? entry.source.bytes,
    sourcePageIndex: entry.pageIndex,
    sourceNavigationTrusted: entry.source.navigationTrusted,
    candidateDoc: temp
  })

  const box = page.getCropBox()
  const rot = normalizeRotation(page.getRotation().angle)
  const rects = marks
    .filter((m) => m.kind === 'redact')
    .flatMap((m) => m.rects)
    .map((r) => visualRectToUser(r, box, rot))
  if (rects.length === 0) return fail('no redaction rects')

  const context = temp.context
  if (!options.allowAnnotations && annotsIntersect(context, page, rects)) {
    return fail('annotation overlaps redaction')
  }

  const content = readContent(context, page)
  if (!content) return fail('unreadable content stream')

  const resources = page.node.Resources()
  if (extGStateSetsFont(context, resources)) return fail('ExtGState sets font')

  const result = scrubContent(content, {
    fonts: parseFonts(context, resources),
    xobjects: parseXObjects(context, resources),
    hiddenProps: collectHiddenProps(context, resources),
    rects,
    onRemovedGlyph: options.onRemovedGlyph,
    allowUnderlyingXObjects: options.mode === 'repaint',
    estimateUnmeasuredText: options.mode === 'repaint',
    scrubFormXObject: (formName, ctm, onRemovedGlyph) =>
      scrubFormOccurrence(context, resources, formName, ctm, rects, options, onRemovedGlyph, 1)
  })
  if (!result.ok) return fail(result.reason)
  if (result.removed === 0) return fail('no glyphs found under redaction')
  stripHiddenProps(context, resources)

  const stream = context.flateStream(result.content)
  page.node.set(PDFName.of('Contents'), context.register(stream))
  const bytes = await temp.save()
  return {
    kind: 'source',
    bytes,
    sourceKey: `redacted:${entry.id}`,
    pageIndex: 0,
    navigationTrusted: true,
    marks
  }
}
