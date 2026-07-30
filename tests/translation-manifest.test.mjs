import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

let server
let makeManifest
let canonicalizeJson
let sha256

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ makeManifest } = await server.ssrLoadModule('/src/renderer/src/translation/types.ts'))
  ;({ canonicalizeJson, sha256 } = await server.ssrLoadModule(
    '/src/renderer/src/translation/hash.ts'
  ))
})

after(async () => {
  await server?.close()
})

test('a job manifest separates structural checks from linguistic review', async () => {
  const manifest = makeManifest({
    sourceHash: 'source-sha256',
    targetLanguage: 'fr',
    pageIds: ['page-1'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })

  assert.deepEqual(manifest.guarantees, {
    pdfStructure: 'pending',
    layout: 'not-checked',
    linguistic: 'not-reviewed'
  })
  assert.equal(manifest.pages[0].state, 'pending')
  assert.equal(manifest.schema, 1)
  assert.match(
    manifest.jobId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  )
})

test('a job manifest expires exactly 24 hours after its creation and records each page', () => {
  const manifest = makeManifest({
    jobId: 'job-1',
    sourceHash: 'source-sha256',
    targetLanguage: 'fr',
    pageIds: ['page-1', 'page-2'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })

  assert.equal(manifest.jobId, 'job-1')
  assert.equal(manifest.createdAt, '2026-07-30T09:00:00.000Z')
  assert.equal(manifest.expiresAt, '2026-07-31T09:00:00.000Z')
  assert.deepEqual(manifest.pages, [
    {
      pageId: 'page-1',
      sourceHash: 'source-sha256',
      state: 'pending',
      issues: []
    },
    {
      pageId: 'page-2',
      sourceHash: 'source-sha256',
      state: 'pending',
      issues: []
    }
  ])
})

test('SHA-256 uses canonical request JSON regardless of object key order', async () => {
  const first = { pageId: 'page-1', options: { targetLanguage: 'fr', formal: true } }
  const sameRequest = { options: { formal: true, targetLanguage: 'fr' }, pageId: 'page-1' }

  assert.equal(canonicalizeJson(first), canonicalizeJson(sameRequest))
  assert.equal(await sha256(canonicalizeJson(first)), await sha256(canonicalizeJson(sameRequest)))
  assert.equal(
    await sha256('PDFx'),
    'faa03d874132de0bec5f2bd98ab52d000a96f9557135deffb97e530a5f40803e'
  )
})

test('canonical request JSON orders locale-sensitive keys by code unit', () => {
  const first = { z: 'last', ä: 'umlaut' }
  const sameRequest = { ä: 'umlaut', z: 'last' }
  const expected = '{"z":"last","ä":"umlaut"}'

  assert.equal(canonicalizeJson(first), expected)
  assert.equal(canonicalizeJson(sameRequest), expected)
})
