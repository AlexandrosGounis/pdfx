import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'
import { accentFallbackFace } from './helpers/translation-fixtures.mjs'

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
  const face = accentFallbackFace()

  assert.equal(fontProgramCovers(face, 'débridement'), false)
})

test('accepts empty glyph outlines only for whitespace', () => {
  const face = accentFallbackFace()

  assert.equal(fontProgramCovers(face, ' \n\t'), true)
})
