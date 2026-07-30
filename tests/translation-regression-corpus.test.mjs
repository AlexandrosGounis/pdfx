import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildTranslationFixture } from './helpers/translation-fixtures.mjs'

test('the regression corpus names every known translation failure class', async () => {
  const names = [
    'multi-run-reflow',
    'accent-fallback',
    'superscript-citation',
    'form-artwork',
    'source-colour',
    'second-pass-editability'
  ]
  for (const name of names) {
    const bytes = await buildTranslationFixture(name)
    assert.ok(bytes.length > 100, `${name} should produce a PDF`)
  }
})
