import fs from 'node:fs'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, PDFName, PDFString, rgb } from 'pdf-lib'

const fontBytes = () => fs.readFileSync('resources/pdf/DejaVuSans.ttf')

async function documentWithFont(customName) {
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)
  const font = await doc.embedFont(fontBytes(), customName ? { customName } : undefined)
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

async function buildSuperscriptCitation(marker = '5') {
  const { doc, font } = await documentWithFont()
  const page = doc.addPage([420, 180])
  page.drawText('classées en 2 catégories', { x: 42, y: 90, size: 15, font })
  page.drawText(marker, { x: 225, y: 101, size: 8, font })
  return doc.save()
}

async function buildNestedFormFontOnly() {
  const { doc, font } = await documentWithFont('DejaVuSans')
  const unusedFont = await doc.embedFont(fontBytes(), { customName: 'UnusedFont' })
  const page = doc.addPage([420, 180])
  const context = doc.context
  const inner = context.flateStream(
    `BT /${font.name} 18 Tf 42 90 Td ${font.encodeText('Nested form source').toString()} Tj ET`,
    {
      Type: 'XObject',
      Subtype: 'Form',
      FormType: 1,
      BBox: [0, 0, 420, 180],
      Resources: context.obj({
        Font: { [font.name]: font.ref }
      })
    }
  )
  const innerRef = context.register(inner)
  const outer = context.flateStream('/Inner Do', {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, 420, 180],
    Resources: context.obj({
      XObject: { Inner: innerRef }
    })
  })
  const outerRef = context.register(outer)
  const unused = context.flateStream(
    `BT /${unusedFont.name} 18 Tf 42 40 Td ${unusedFont.encodeText('Unused form').toString()} Tj ET`,
    {
      Type: 'XObject',
      Subtype: 'Form',
      FormType: 1,
      BBox: [0, 0, 420, 180],
      Resources: context.obj({
        Font: { [unusedFont.name]: unusedFont.ref }
      })
    }
  )
  const unusedRef = context.register(unused)
  page.node.set(
    PDFName.of('Resources'),
    context.obj({
      XObject: { Outer: outerRef, Unused: unusedRef }
    })
  )
  page.node.addContentStream(context.register(context.flateStream('/Outer Do')))
  return doc.save()
}

async function buildLinkAnnotation() {
  const { doc, font } = await documentWithFont()
  doc.addPage([420, 180]).drawText('Leading page', { x: 42, y: 100, size: 18, font })
  const page = doc.addPage([420, 180])
  page.drawText('Visit example', { x: 42, y: 100, size: 18, font })
  page.drawText('Same page', { x: 42, y: 64, size: 16, font })
  const context = doc.context
  const uriLink = context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [40, 96, 172, 122],
    Border: [0, 0, 0],
    A: context.obj({
      S: 'URI',
      URI: PDFString.of('https://example.test/reference')
    })
  })
  const selfLink = context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [40, 60, 142, 84],
    Border: [0, 0, 0],
    Dest: context.obj([page.ref, PDFName.of('XYZ'), 0, 180, null])
  })
  page.node.set(
    PDFName.of('Annots'),
    context.obj([context.register(uriLink), context.register(selfLink)])
  )
  return doc.save()
}

async function buildCrossPageLink() {
  const { doc, font } = await documentWithFont()
  const destinationPage = doc.addPage([420, 180])
  destinationPage.drawText('Destination page', { x: 42, y: 100, size: 18, font })
  const page = doc.addPage([420, 180])
  page.drawText('Go to destination', { x: 42, y: 100, size: 18, font })
  const context = doc.context
  const link = context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [40, 96, 210, 122],
    Border: [0, 0, 0],
    Dest: context.obj([destinationPage.ref, PDFName.of('Fit')])
  })
  page.node.set(PDFName.of('Annots'), context.obj([context.register(link)]))
  return doc.save()
}

async function buildNamedDestinationLink({ registry, target }) {
  const { doc, font } = await documentWithFont()
  const destinationPage = doc.addPage([420, 180])
  destinationPage.drawText('Named destination page', { x: 42, y: 100, size: 18, font })
  const linkPage = doc.addPage([420, 180])
  linkPage.drawText('Go to named destination', { x: 42, y: 100, size: 18, font })
  const context = doc.context
  const destinationName = registry === 'legacy' ? 'LegacyDestination' : 'TreeDestination'
  const annotation = context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [40, 96, 260, 122],
    Border: [0, 0, 0],
    Dest:
      registry === 'legacy'
        ? PDFName.of(destinationName)
        : PDFString.of(destinationName)
  })
  linkPage.node.set(PDFName.of('Annots'), context.obj([context.register(annotation)]))
  const destination = context.obj([
    target === 'self' ? linkPage.ref : destinationPage.ref,
    PDFName.of('XYZ'),
    0,
    180,
    null
  ])
  if (registry === 'legacy') {
    doc.catalog.set(
      PDFName.of('Dests'),
      context.obj({
        [destinationName]: destination
      })
    )
  } else {
    doc.catalog.set(
      PDFName.of('Names'),
      context.obj({
        Dests: context.obj({
          Names: context.obj([PDFString.of(destinationName), destination])
        })
      })
    )
  }
  return doc.save()
}

async function buildTextAnnotation() {
  const { doc, font } = await documentWithFont()
  const page = doc.addPage([420, 180])
  page.drawText('Annotated source', { x: 42, y: 100, size: 18, font })
  const context = doc.context
  const annotation = context.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [40, 96, 210, 122],
    Contents: PDFString.of('Source note'),
    P: page.ref
  })
  page.node.set(PDFName.of('Annots'), context.obj([context.register(annotation)]))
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
    'superscript-unicode': () => buildSuperscriptCitation('⁵'),
    'superscript-bracketed': () => buildSuperscriptCitation('[5]'),
    'superscript-parenthesized': () => buildSuperscriptCitation('(5)'),
    'superscript-dagger': () => buildSuperscriptCitation('†'),
    'nested-form-font-only': buildNestedFormFontOnly,
    'link-annotation': buildLinkAnnotation,
    'cross-page-link': buildCrossPageLink,
    'named-self-link-legacy': () =>
      buildNamedDestinationLink({ registry: 'legacy', target: 'self' }),
    'named-self-link-nametree': () =>
      buildNamedDestinationLink({ registry: 'nametree', target: 'self' }),
    'named-cross-page-link-legacy': () =>
      buildNamedDestinationLink({ registry: 'legacy', target: 'other' }),
    'named-cross-page-link-nametree': () =>
      buildNamedDestinationLink({ registry: 'nametree', target: 'other' }),
    'text-annotation': buildTextAnnotation,
    'form-artwork': buildFormArtwork,
    'source-colour': buildSourceColour,
    'second-pass-editability': buildSecondPass
  }
  const build = builders[name]
  if (!build) throw new Error(`Unknown translation fixture: ${name}`)
  return build()
}
