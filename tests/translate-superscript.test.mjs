import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'
import { superscriptCitationFixture } from './helpers/translation-fixtures.mjs'

let server
let lineFillReplacements

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ lineFillReplacements } = await server.ssrLoadModule('/src/renderer/src/pdfx/translate.ts'))
})

after(async () => {
  await server?.close()
})

test('reattaches a small adjacent citation to the translated line', () => {
  const { main, note } = superscriptCitationFixture()

  const fill = lineFillReplacements(
    [{ segment: main, text: 'classées en 2 catégories' }],
    [main, note],
    841.89
  )

  assert.equal(fill.length, 1)
  assert.equal(fill[0].segment.index, note.index)
  assert.equal(fill[0].segment.line, main.line)
  assert.equal(fill[0].segment.baselineY, note.baselineY)
})
