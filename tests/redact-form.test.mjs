import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'
import { buildFormArtworkFixture } from './helpers/translation-fixtures.mjs'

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
  assert.equal(await scrubFixture(await buildFormArtworkFixture()), '')
})

test('repaint descends into a Form XObject painted after another removed text run', async () => {
  assert.equal(await scrubFixture(await buildFormArtworkFixture({ directTextBefore: true })), '')
})

test('repaint keeps an inspected decoration whose oversized Form BBox overlaps removed text', async () => {
  assert.equal(
    await scrubFixture(
      await buildFormArtworkFixture({
        directTextBefore: true,
        trailingPageSizedDecoration: true
      })
    ),
    ''
  )
})
