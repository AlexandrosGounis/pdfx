import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { PDFDocument, PDFName } from 'pdf-lib'
import { createServer } from 'vite'
import { buildTranslationFixture } from './helpers/translation-fixtures.mjs'

let createFontPicker
let extractPageFontFiles
let normalizeFontName
let server

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ extractPageFontFiles, normalizeFontName } = await server.ssrLoadModule(
    '/src/renderer/src/pdfx/source-fonts.ts'
  ))
  ;({ createFontPicker } = await server.ssrLoadModule('/src/renderer/src/pdfx/translate-fonts.ts'))
})

after(async () => {
  await server?.close()
})

test('re-embeds a font found only in a referenced nested Form XObject', async () => {
  const bytes = Uint8Array.from(await buildTranslationFixture('nested-form-font-only'))
  const source = await PDFDocument.load(bytes)
  const pageFonts = source.getPage(0).node.Resources()?.lookup(PDFName.of('Font'))
  assert.equal(pageFonts?.entries().length ?? 0, 0)

  const sourceFonts = extractPageFontFiles(source, 0)
  assert.equal(sourceFonts.has('unusedfont'), false)
  const [alias, programs] = [...sourceFonts.entries()].find(([name]) => /dejavu/u.test(name)) ?? []
  assert.ok(alias, 'the nested Form font alias must be discovered')
  assert.ok(programs[0].load()?.length > 100_000, 'the nested font program must be decodable')

  const target = await PDFDocument.create()
  const picked = await createFontPicker(target, sourceFonts).pick(
    {
      family: 'sans',
      bold: false,
      italic: false,
      condensed: false,
      fontName: alias
    },
    'Nested form translation'
  )
  assert.equal(normalizeFontName(picked.font.name), alias)
})

test('terminates a referenced Form XObject resource cycle', async () => {
  const source = await PDFDocument.create()
  const page = source.addPage([200, 100])
  const context = source.context
  const cycle = context.flateStream('/Cycle Do', {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, 200, 100]
  })
  const cycleRef = context.register(cycle)
  cycle.dict.set(
    PDFName.of('Resources'),
    context.obj({
      XObject: { Cycle: cycleRef }
    })
  )
  page.node.set(
    PDFName.of('Resources'),
    context.obj({
      XObject: { Cycle: cycleRef }
    })
  )
  page.node.addContentStream(context.register(context.flateStream('/Cycle Do')))

  const reloaded = await PDFDocument.load(await source.save())
  assert.deepEqual([...extractPageFontFiles(reloaded, 0)], [])
})
