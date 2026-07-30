import fs from 'node:fs'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, PDFName, rgb } from 'pdf-lib'

const fontBytes = () => fs.readFileSync('resources/pdf/DejaVuSans.ttf')

async function documentWithFont() {
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)
  const font = await doc.embedFont(fontBytes())
  return { doc, font }
}

async function buildMultiRun() {
  const { doc, font } = await documentWithFont()
  const page = doc.addPage([500, 180])
  page.drawText('Primary', { x: 48, y: 110, size: 18, font })
  page.drawText('metric', { x: 118, y: 110, size: 18, font })
  page.drawText('secondary', { x: 185, y: 110, size: 18, font })
  return doc.save()
}

async function buildAccentFallback() {
  const { doc, font } = await documentWithFont()
  const page = doc.addPage([360, 160])
  page.drawText('Débridement et sécurité', { x: 42, y: 88, size: 18, font })
  return doc.save()
}

export function superscriptCitationFixture() {
  const main = {
    family: 'sans',
    bold: true,
    italic: false,
    condensed: false,
    fontName: 'Rubik-Bold',
    index: 4,
    line: 3,
    block: 0,
    text: 'into 2 categories',
    rect: { x: 0.5611, y: 0.1296, w: 0.1428, h: 0.0297 },
    fontSize: 14,
    widthPts: 118.258,
    baselineX: 0.5623,
    baselineY: 0.1524
  }
  const note = {
    ...main,
    index: 3,
    line: 2,
    text: '5',
    rect: { x: 0.7016, y: 0.1306, w: 0.0086, h: 0.0187 },
    fontSize: 8.162,
    widthPts: 5.273,
    baselineX: 0.7028,
    baselineY: 0.1446
  }
  return { main, note }
}

async function buildSuperscriptCitation() {
  const { doc, font } = await documentWithFont()
  const page = doc.addPage([420, 180])
  page.drawText('classées en 2 catégories', { x: 42, y: 90, size: 16, font })
  page.drawText('5', { x: 225, y: 101, size: 8, font })
  return doc.save()
}

export async function buildFormArtworkFixture({
  directTextBefore = false,
  trailingPageSizedDecoration = false
} = {}) {
  const { doc, font } = await documentWithFont()
  const page = doc.addPage([200, 200])
  const context = doc.context
  const formResources = context.obj({
    Font: { [font.name]: font.ref }
  })
  const form = context.flateStream(`BT /${font.name} 20 Tf 10 20 Td (SECRET) Tj ET`, {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, 120, 50],
    Resources: formResources
  })
  const formRef = context.register(form)
  const decoration = context.flateStream('q 1 0 0 1 190 0 cm 0 0 10 200 re 0.5 g f Q', {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, 200, 200],
    Resources: context.obj({})
  })
  const decorationRef = context.register(decoration)
  page.node.set(
    PDFName.of('Resources'),
    context.obj({
      Font: { [font.name]: font.ref },
      XObject: { Fm0: formRef, Decoration: decorationRef }
    })
  )
  page.node.addContentStream(
    context.register(
      context.flateStream(
        (directTextBefore ? `BT /${font.name} 20 Tf 30 120 Td (FIRST) Tj ET ` : '') +
          'q 1 0 0 1 20 100 cm /Fm0 Do Q' +
          (trailingPageSizedDecoration ? ' /Decoration Do' : '')
      )
    )
  )
  return doc.save()
}

async function buildFormArtwork() {
  return buildFormArtworkFixture()
}

async function buildSourceColour() {
  const { doc, font } = await documentWithFont()
  const page = doc.addPage([360, 180])
  page.drawRectangle({ x: 36, y: 48, width: 288, height: 80, color: rgb(0.12, 0.36, 0.68) })
  page.drawText('Couleur source', { x: 54, y: 78, size: 22, font, color: rgb(1, 0.88, 0.2) })
  return doc.save()
}

async function buildSecondPass() {
  const { doc, font } = await documentWithFont()
  const page = doc.addPage([360, 160])
  page.drawText('Texte éditable au second passage', { x: 42, y: 82, size: 16, font })
  return doc.save()
}

export function accentFallbackFace() {
  return {
    hasGlyphForCodePoint: () => true,
    glyphForCodePoint: () => ({ bbox: { width: 0, height: 0 } })
  }
}

export async function buildTranslationFixture(name) {
  const builders = {
    'multi-run-reflow': buildMultiRun,
    'accent-fallback': buildAccentFallback,
    'superscript-citation': buildSuperscriptCitation,
    'form-artwork': buildFormArtwork,
    'source-colour': buildSourceColour,
    'second-pass-editability': buildSecondPass
  }
  const build = builders[name]
  if (!build) throw new Error(`Unknown translation fixture: ${name}`)
  return build()
}
