import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'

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
