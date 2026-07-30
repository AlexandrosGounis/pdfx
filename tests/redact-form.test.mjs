import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, test } from 'node:test'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, PDFName } from 'pdf-lib'
import { createServer } from 'vite'

let server
let buildRedactedSourcePage

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ buildRedactedSourcePage } = await server.ssrLoadModule(
    '/src/renderer/src/pdfx/redact/index.ts'
  ))
})

after(async () => {
  await server?.close()
})

async function formTextFixture({
  directTextBefore = false,
  trailingPageSizedDecoration = false
} = {}) {
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)
  const page = doc.addPage([200, 200])
  const font = await doc.embedFont(fs.readFileSync('resources/pdf/DejaVuSans.ttf'))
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
    // Some authoring tools use the whole page as the form BBox even when the actual
    // decoration only paints a narrow strip at the edge.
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

async function scrubFixture(bytes) {
  const removed = []
  const result = await buildRedactedSourcePage(
    {
      id: 'form-text-fixture',
      pageIndex: 0,
      source: { bytes }
    },
    [
      {
        id: 'mark',
        kind: 'redact',
        color: 'black',
        rects: [{ x: 0.1, y: 0.25, w: 0.55, h: 0.25 }]
      }
    ],
    undefined,
    {
      mode: 'repaint',
      allowAnnotations: true,
      onRemovedGlyph: (glyph) => removed.push(glyph)
    }
  )

  assert.ok(result, 'the page should stay on the surgical repaint path')
  assert.ok(removed.length > 0, 'the nested text glyphs should be removed')
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const output = await getDocument({ data: result.bytes }).promise
  const text = await (await output.getPage(1)).getTextContent()
  return text.items.map((item) => item.str).join('')
}

test('repaint scrubs text drawn inside a placed Form XObject', async () => {
  assert.equal(await scrubFixture(await formTextFixture()), '')
})

test('repaint descends into a Form XObject painted after another removed text run', async () => {
  assert.equal(await scrubFixture(await formTextFixture({ directTextBefore: true })), '')
})

test('repaint keeps an inspected decoration whose oversized Form BBox overlaps removed text', async () => {
  assert.equal(
    await scrubFixture(
      await formTextFixture({
        directTextBefore: true,
        trailingPageSizedDecoration: true
      })
    ),
    ''
  )
})
