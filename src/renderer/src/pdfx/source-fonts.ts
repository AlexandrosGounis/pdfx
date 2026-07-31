import { PDFHexString, PDFName, PDFRawStream, PDFString, decodePDFRawStream } from 'pdf-lib'
import type { PDFContext, PDFDict, PDFDocument } from 'pdf-lib'
import { asArray, asDict, asName, resolve } from './redact/lookup'
import { readContent } from './redact/page-content'
import { tokenizeContent } from './redact/tokens'

const name = PDFName.of.bind(PDFName)

/** Subset tags ("ABCDEF+Frutiger") vary per subset of the same face; match without them. */
export const normalizeFontName = (ps: string): string => ps.replace(/^[A-Z]{6}\+/, '').toLowerCase()

/**
 * A font program found in the page resources. Decoding is deferred and memoized: pages
 * routinely carry fonts (a 20 MB CJK face, say) that no replacement will ever ask for.
 */
export interface SourceFontProgram {
  load(): Uint8Array | null
}

/** BaseFont may legally be a name, and readers tolerate a string; accept both. */
const asFontName = (
  context: PDFContext,
  obj: Parameters<typeof resolve>[1]
): string | undefined => {
  const named = asName(context, obj)
  if (named !== undefined) return named
  const value = resolve(context, obj)
  if (value instanceof PDFString || value instanceof PDFHexString) return value.decodeText()
  return undefined
}

function deferredProgram(stream: PDFRawStream): SourceFontProgram {
  let loaded: Uint8Array | null | undefined
  return {
    load() {
      if (loaded === undefined) {
        try {
          loaded = decodePDFRawStream(stream).decode()
        } catch {
          loaded = null
        }
      }
      return loaded
    }
  }
}

/**
 * The embeddable font program of a font dict, in a format fontkit can re-embed: FontFile2
 * (TrueType, incl. the Type0/CIDFontType2 descendant) or FontFile3 with Subtype OpenType.
 * Bare-CFF FontFile3 and Type1 FontFile need containers of their own and are left to the
 * substitution ladder. Also returns every name the font is known by — pdf.js reports the
 * DESCENDANT BaseFont (or the descriptor's FontName) for composite fonts, while the outer
 * dict carries the CMap-suffixed name, so all of them must key the same program.
 */
function fontEntry(
  context: PDFContext,
  fontDict: PDFDict
): { aliases: string[]; program: SourceFontProgram } | null {
  const aliases: string[] = []
  const outer = asFontName(context, fontDict.get(name('BaseFont')))
  if (outer) aliases.push(outer)
  let target: PDFDict | undefined = fontDict
  if (asName(context, fontDict.get(name('Subtype'))) === 'Type0') {
    const descendants = asArray(context, fontDict.get(name('DescendantFonts')))
    target = descendants && descendants.size() > 0 ? asDict(context, descendants.get(0)) : undefined
    const inner = target ? asFontName(context, target.get(name('BaseFont'))) : undefined
    if (inner) aliases.push(inner)
  }
  const descriptor = target ? asDict(context, target.get(name('FontDescriptor'))) : undefined
  if (!descriptor) return null
  const descriptorName = asFontName(context, descriptor.get(name('FontName')))
  if (descriptorName) aliases.push(descriptorName)
  if (aliases.length === 0) return null
  const file2 = resolve(context, descriptor.get(name('FontFile2')))
  if (file2 instanceof PDFRawStream) return { aliases, program: deferredProgram(file2) }
  const file3 = resolve(context, descriptor.get(name('FontFile3')))
  if (file3 instanceof PDFRawStream) {
    if (asName(context, file3.dict.get(name('Subtype'))) === 'OpenType') {
      return { aliases, program: deferredProgram(file3) }
    }
  }
  return null
}

/**
 * Font programs reachable from a page: direct /Font resources plus the resources of Form
 * XObjects that its content actually paints, recursively. Programs are keyed by every normalized
 * name each font is known by. A name can map to several programs (two subsets of one face, or
 * distinct fonts sharing a BaseFont) — callers try candidates in order until one covers their
 * text. Best effort: anything unreadable is simply absent.
 */
export function extractPageFontFiles(
  doc: PDFDocument,
  pageIndex: number
): Map<string, SourceFontProgram[]> {
  const files = new Map<string, SourceFontProgram[]>()
  try {
    const page = doc.getPage(pageIndex)
    const context = doc.context
    const seenFonts = new Set<PDFDict>()
    const seenForms = new Set<PDFRawStream>()

    const collectFonts = (resources: PDFDict | undefined): void => {
      const fonts = resources ? asDict(context, resources.get(name('Font'))) : undefined
      if (!fonts) return
      for (const [, value] of fonts.entries()) {
        const dict = asDict(context, value)
        if (!dict || seenFonts.has(dict)) continue
        seenFonts.add(dict)
        const entry = fontEntry(context, dict)
        if (!entry) continue
        for (const alias of new Set(entry.aliases.map(normalizeFontName))) {
          const list = files.get(alias) ?? []
          if (!list.includes(entry.program)) list.push(entry.program)
          files.set(alias, list)
        }
      }
    }

    const pendingForms: Array<{
      resources: PDFDict | undefined
      content: Uint8Array | null
    }> = []

    const enqueueReferencedForms = (
      resources: PDFDict | undefined,
      content: Uint8Array | null
    ): void => {
      collectFonts(resources)
      if (!resources || !content) return
      const tokens = tokenizeContent(content)
      if (!tokens) return
      const referenced = new Set<string>()
      let pendingName: string | null = null
      for (const token of tokens) {
        if (token.type === 'name') {
          pendingName = token.value
          continue
        }
        if (token.type !== 'op') continue
        if (token.value === 'Do' && pendingName) referenced.add(pendingName)
        pendingName = null
      }
      const xobjects = asDict(context, resources.get(name('XObject')))
      if (!xobjects) return
      const nestedForms: Array<{
        resources: PDFDict
        content: Uint8Array
      }> = []
      for (const xobjectName of referenced) {
        const target = resolve(context, xobjects.get(name(xobjectName)))
        if (
          !(target instanceof PDFRawStream) ||
          asName(context, target.dict.get(name('Subtype'))) !== 'Form' ||
          seenForms.has(target)
        ) {
          continue
        }
        seenForms.add(target)
        let nestedContent: Uint8Array
        try {
          nestedContent = decodePDFRawStream(target).decode()
        } catch {
          continue
        }
        const nestedResources = asDict(context, target.dict.get(name('Resources'))) ?? resources
        nestedForms.push({ resources: nestedResources, content: nestedContent })
      }
      for (let index = nestedForms.length - 1; index >= 0; index -= 1) {
        pendingForms.push(nestedForms[index])
      }
    }

    let pageContent: Uint8Array | null = null
    try {
      pageContent = readContent(context, page)
    } catch {
      // Keep page-level fonts even when the content stream cannot be decoded.
    }
    pendingForms.push({ resources: page.node.Resources(), content: pageContent })
    while (pendingForms.length > 0) {
      const current = pendingForms.pop()
      if (current) enqueueReferencedForms(current.resources, current.content)
    }
  } catch {
    // A malformed resource tree falls back to substitution, never to a failed replacement.
  }
  return files
}
