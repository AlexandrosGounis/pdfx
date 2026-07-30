import { StandardFonts } from 'pdf-lib'
import type { PDFDocument, PDFFont } from 'pdf-lib'
import fontkit from '@pdf-lib/fontkit'
import type { SegmentStyle } from '../ai/page-segments'
import { normalizeFontName } from './source-fonts'
import type { SourceFontProgram } from './source-fonts'

const ASSET_BASE = import.meta.env.VITE_PDFX_WEB
  ? new URL('/pdf/', location.href).href
  : 'pdfx-assets://pdf/'

const STANDARD: Record<string, StandardFonts> = {
  sans: StandardFonts.Helvetica,
  'sans-bold': StandardFonts.HelveticaBold,
  'sans-italic': StandardFonts.HelveticaOblique,
  'sans-bold-italic': StandardFonts.HelveticaBoldOblique,
  serif: StandardFonts.TimesRoman,
  'serif-bold': StandardFonts.TimesRomanBold,
  'serif-italic': StandardFonts.TimesRomanItalic,
  'serif-bold-italic': StandardFonts.TimesRomanBoldItalic,
  mono: StandardFonts.Courier,
  'mono-bold': StandardFonts.CourierBold,
  'mono-italic': StandardFonts.CourierOblique,
  'mono-bold-italic': StandardFonts.CourierBoldOblique
}

// Standard 14 faces are not embedded: readers substitute a metrically compatible local
// face, and real PDF.js output can be just under 1% wider than pdf-lib's AFM measurement.
// Reserve that variance during wrapping instead of discovering it as right-edge overflow.
const STANDARD_WIDTH_SAFETY = 1.01

function unicodeFile(style: SegmentStyle): string {
  if (style.family === 'mono') return 'DejaVuSansMono.ttf'
  if (style.family === 'serif') return style.bold ? 'DejaVuSerif-Bold.ttf' : 'DejaVuSerif.ttf'
  if (style.condensed) {
    return style.bold ? 'DejaVuSansCondensed-Bold.ttf' : 'DejaVuSansCondensed.ttf'
  }
  if (style.bold) return 'DejaVuSans-Bold.ttf'
  if (style.italic) return 'DejaVuSans-Oblique.ttf'
  return 'DejaVuSans.ttf'
}

const styleKey = (style: SegmentStyle): string =>
  style.family + (style.bold ? '-bold' : '') + (style.italic ? '-italic' : '')

const fileBytes = new Map<string, Promise<ArrayBuffer>>()

const loadFileBytes = (file: string): Promise<ArrayBuffer> => {
  let bytes = fileBytes.get(file)
  if (!bytes) {
    bytes = fetch(ASSET_BASE + file).then((response) => {
      if (!response.ok) throw new Error(`Font fetch failed: ${file} (${response.status})`)
      return response.arrayBuffer()
    })
    fileBytes.set(file, bytes)
  }
  return bytes
}

const charsets = new WeakMap<PDFFont, Set<number>>()

export const fontCovers = (font: PDFFont, text: string): boolean => {
  let charset = charsets.get(font)
  if (!charset) {
    charset = new Set(font.getCharacterSet())
    charsets.set(font, charset)
  }
  for (const ch of text) {
    if (ch !== '\n' && !charset.has(ch.codePointAt(0) as number)) return false
  }
  return true
}

export interface PickedFont {
  font: PDFFont
  capHeightEm: number | null
  widthSafety: number
}

export interface FontPicker {
  pick(style: SegmentStyle, text: string): Promise<PickedFont>
}

function measuredCapHeightEm(bytes: ArrayBuffer): number | null {
  try {
    const parsed = fontkit.create(new Uint8Array(bytes) as Buffer)
    const glyph = parsed.layout('H').glyphs[0]
    if (!glyph) return null
    return glyph.bbox.maxY / parsed.unitsPerEm
  } catch {
    return null
  }
}

function standardCapHeightEm(font: PDFFont): number | null {
  const embedded = font as unknown as { embedder?: { font?: { CapHeight?: number } } }
  const capHeight = embedded.embedder?.font?.CapHeight
  return typeof capHeight === 'number' ? capHeight / 1000 : null
}

interface ParsedProgram {
  buffer: ArrayBuffer
  covers(text: string): boolean
  capHeightEm: number | null
}

interface FontProgramFace {
  hasGlyphForCodePoint(codePoint: number): boolean
  glyphForCodePoint(codePoint: number): {
    bbox?: { width?: number; height?: number }
  }
}

export function fontProgramCovers(parsed: FontProgramFace, text: string): boolean {
  for (const ch of text) {
    if (ch === '\n') continue
    const codePoint = ch.codePointAt(0) as number
    if (!parsed.hasGlyphForCodePoint(codePoint)) return false
    if (!/\s/u.test(ch)) {
      const box = parsed.glyphForCodePoint(codePoint).bbox
      if (!box || (box.width ?? 0) <= 0 || (box.height ?? 0) <= 0) return false
    }
  }
  return true
}

function parseProgram(bytes: Uint8Array): ParsedProgram | null {
  try {
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ) as ArrayBuffer
    const parsed = fontkit.create(new Uint8Array(buffer) as Buffer)
    const glyph = parsed.layout('H').glyphs[0]
    return {
      buffer,
      // The coverage check rejects both format-4 cmap holes and subset fonts whose cmap still
      // names glyphs that were stripped down to empty outlines.
      covers: (text) => fontProgramCovers(parsed, text),
      capHeightEm: glyph ? glyph.bbox.maxY / parsed.unitsPerEm : null
    }
  } catch {
    return null
  }
}

export function createFontPicker(
  doc: PDFDocument,
  sourceFonts: Map<string, SourceFontProgram[]> = new Map()
): FontPicker {
  const parsedPrograms = new Map<SourceFontProgram, ParsedProgram | null>()
  const embedded = new Map<SourceFontProgram, PickedFont>()
  const standard = new Map<string, PickedFont>()
  const unicode = new Map<string, PickedFont>()
  let fontkitRegistered = false

  const registerFontkit = (): void => {
    if (!fontkitRegistered) {
      doc.registerFontkit(fontkit)
      fontkitRegistered = true
    }
  }

  // The face the document itself uses, re-embedded from its own font program. A name can
  // have several candidate programs (subsets of one face); the first whose glyphs actually
  // cover the new text wins. Null when none does — coverage depends on the text, so it is
  // checked per pick, but parsing and embedding are cached per program.
  const originalFor = async (style: SegmentStyle, text: string): Promise<PickedFont | null> => {
    if (!style.fontName) return null
    const candidates = sourceFonts.get(normalizeFontName(style.fontName))
    if (!candidates) return null
    for (const candidate of candidates) {
      let parsed = parsedPrograms.get(candidate)
      if (parsed === undefined) {
        const bytes = candidate.load()
        parsed = bytes ? parseProgram(bytes) : null
        parsedPrograms.set(candidate, parsed)
      }
      if (!parsed || !parsed.covers(text)) continue
      let picked = embedded.get(candidate)
      if (!picked) {
        try {
          registerFontkit()
          const font = await doc.embedFont(parsed.buffer, { subset: true })
          picked = { font, capHeightEm: parsed.capHeightEm, widthSafety: 1 }
          embedded.set(candidate, picked)
        } catch {
          parsedPrograms.set(candidate, null)
          continue
        }
      }
      return picked
    }
    return null
  }

  const standardFor = async (key: string): Promise<PickedFont> => {
    let picked = standard.get(key)
    if (!picked) {
      const font = await doc.embedFont(STANDARD[key] ?? StandardFonts.Helvetica)
      picked = {
        font,
        capHeightEm: standardCapHeightEm(font),
        widthSafety: STANDARD_WIDTH_SAFETY
      }
      standard.set(key, picked)
    }
    return picked
  }

  const unicodeFor = async (style: SegmentStyle): Promise<PickedFont> => {
    const file = unicodeFile(style)
    let picked = unicode.get(file)
    if (!picked) {
      registerFontkit()
      const bytes = await loadFileBytes(file)
      const font = await doc.embedFont(bytes, { subset: true })
      picked = { font, capHeightEm: measuredCapHeightEm(bytes), widthSafety: 1 }
      unicode.set(file, picked)
    }
    return picked
  }

  return {
    async pick(style, text) {
      const own = await originalFor(style, text)
      if (own) return own
      const base = await standardFor(styleKey(style))
      return fontCovers(base.font, text) && !style.condensed ? base : unicodeFor(style)
    }
  }
}
