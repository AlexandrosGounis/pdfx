import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

let server
let fontProgramCovers

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ fontProgramCovers } = await server.ssrLoadModule('/src/renderer/src/pdfx/translate-fonts.ts'))
})

after(async () => {
  await server?.close()
})

test('rejects a font whose cmap points to an empty glyph outline', () => {
  const face = {
    hasGlyphForCodePoint: () => true,
    glyphForCodePoint: () => ({ bbox: { width: 0, height: 0 } })
  }

  assert.equal(fontProgramCovers(face, 'débridement'), false)
})

test('accepts empty glyph outlines only for whitespace', () => {
  const face = {
    hasGlyphForCodePoint: () => true,
    glyphForCodePoint: () => ({ bbox: { width: 0, height: 0 } })
  }

  assert.equal(fontProgramCovers(face, ' \n\t'), true)
})
