import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, test } from 'node:test'
import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'

let server
let makeManifest
let matchRecoverableTranslationJob
let translationGuaranteeLabels
let translationJobControls
let translationPageProvenance
let translationPageRows
let validatedResponseCacheEntry

const originalDocument = globalThis.document
const originalDOMMatrix = globalThis.DOMMatrix
const originalImageData = globalThis.ImageData
const originalPath2D = globalThis.Path2D

before(async () => {
  globalThis.DOMMatrix = DOMMatrix
  globalThis.ImageData = ImageData
  globalThis.Path2D = Path2D
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas')
      return createCanvas(1, 1)
    }
  }
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ makeManifest } = await server.ssrLoadModule('/src/renderer/src/translation/types.ts'))
  ;({
    matchRecoverableTranslationJob,
    translationGuaranteeLabels,
    translationJobControls,
    translationPageProvenance,
    translationPageRows,
    validatedResponseCacheEntry
  } = await server.ssrLoadModule('/src/renderer/src/app/useTranslationJob.ts'))
})

after(async () => {
  await server?.close()
  globalThis.document = originalDocument
  globalThis.DOMMatrix = originalDOMMatrix
  globalThis.ImageData = originalImageData
  globalThis.Path2D = originalPath2D
})

function manifest(pageIds = ['page-1']) {
  return makeManifest({
    jobId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds,
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
}

test('the UI never labels structural QA as translation verified', () => {
  const readyManifest = manifest()
  readyManifest.state = 'ready'
  readyManifest.guarantees = {
    pdfStructure: 'passed',
    layout: 'warning',
    linguistic: 'not-reviewed'
  }

  const labels = translationGuaranteeLabels(readyManifest)

  assert.deepEqual(labels, [
    'PDF structure passed',
    'Layout review advised',
    'Linguistic review not performed'
  ])
  assert.equal(
    labels.some((label) => /translation verified/i.test(label)),
    false
  )
})

test('page rows expose durable state, request attempts, warnings, and issue codes', () => {
  const running = manifest(['page-1', 'page-2', 'page-3'])
  running.state = 'running'
  running.pages[0].state = 'translated'
  running.pages[0].requestHash = 'b'.repeat(64)
  running.pages[0].responseHash = 'c'.repeat(64)
  running.pages[1].state = 'candidate-ready'
  running.pages[1].requestHash = 'd'.repeat(64)
  running.pages[1].responseHash = 'e'.repeat(64)
  running.pages[1].candidateHash = 'f'.repeat(64)
  running.pages[1].issues = [
    {
      code: 'possible-overlap',
      severity: 'warning',
      pageId: 'page-2',
      message: 'Review this region'
    }
  ]
  running.pages[2].state = 'failed'
  running.pages[2].issues = [
    {
      code: 'provider-failure',
      severity: 'blocking',
      pageId: 'page-3',
      message: 'Provider unavailable'
    }
  ]

  assert.deepEqual(translationPageRows(running, { 'page-1': 2, 'page-3': 3 }), [
    {
      pageId: 'page-1',
      state: 'translated',
      attempts: 2,
      issueCodes: []
    },
    {
      pageId: 'page-2',
      state: 'warning',
      attempts: null,
      issueCodes: ['possible-overlap']
    },
    {
      pageId: 'page-3',
      state: 'failed',
      attempts: 3,
      issueCodes: ['provider-failure']
    }
  ])
})

test('recovery remaps durable page ids only when every source identity matches uniquely', () => {
  const recoverable = manifest(['old-page-1', 'old-page-2'])
  recoverable.state = 'running'
  recoverable.pages[0].sourceHash = '1'.repeat(64)
  recoverable.pages[0].sourcePageIndex = 0
  recoverable.pages[1].sourceHash = '2'.repeat(64)
  recoverable.pages[1].sourcePageIndex = 4

  assert.deepEqual(
    matchRecoverableTranslationJob(recoverable, [
      { pageId: 'current-page-b', sourceHash: '2'.repeat(64), sourcePageIndex: 4 },
      { pageId: 'current-page-a', sourceHash: '1'.repeat(64), sourcePageIndex: 0 }
    ]),
    {
      resumable: true,
      runtimePageIds: {
        'old-page-1': 'current-page-a',
        'old-page-2': 'current-page-b'
      }
    }
  )

  const mismatch = matchRecoverableTranslationJob(recoverable, [
    { pageId: 'current-page-a', sourceHash: '1'.repeat(64), sourcePageIndex: 0 }
  ])
  assert.equal(mismatch.resumable, false)
  assert.deepEqual(mismatch.runtimePageIds, {})
  assert.match(mismatch.reason, /source identit/i)
})

test('ambiguous recovery identities fail closed and allow deletion only', () => {
  const recoverable = manifest(['old-page'])
  recoverable.state = 'failed'
  recoverable.pages[0].sourceHash = '1'.repeat(64)
  recoverable.pages[0].sourcePageIndex = 0

  const match = matchRecoverableTranslationJob(recoverable, [
    { pageId: 'current-page-a', sourceHash: '1'.repeat(64), sourcePageIndex: 0 },
    { pageId: 'current-page-b', sourceHash: '1'.repeat(64), sourcePageIndex: 0 }
  ])
  const controls = translationJobControls(recoverable, false, match.resumable)

  assert.equal(match.resumable, false)
  assert.deepEqual(controls, {
    canCancel: false,
    canRetry: false,
    canDiscard: true,
    canApply: false
  })
})

test('provenance distinguishes passed, warning, and modified-after-check', () => {
  const checked = manifest(['passed', 'warning', 'modified'])
  checked.state = 'ready'
  checked.guarantees.pdfStructure = 'passed'
  checked.pages = checked.pages.map((page) => ({
    ...page,
    state: 'candidate-ready',
    requestHash: 'b'.repeat(64),
    responseHash: 'c'.repeat(64),
    candidateHash: 'd'.repeat(64)
  }))
  checked.pages[1].issues = [
    {
      code: 'possible-artwork-drift',
      severity: 'warning',
      pageId: 'warning',
      message: 'Review artwork'
    }
  ]

  assert.deepEqual(translationPageProvenance(checked, 'passed'), {
    kind: 'passed',
    label: 'PDF structure passed'
  })
  assert.deepEqual(translationPageProvenance(checked, 'warning'), {
    kind: 'warning',
    label: 'Layout review advised'
  })
  assert.deepEqual(translationPageProvenance(checked, 'modified', new Set(['modified'])), {
    kind: 'modified',
    label: 'Modified after check'
  })
})

test('apply remains an explicit control after preparation and is never a preparation side effect', () => {
  const ready = manifest()
  ready.state = 'ready'
  ready.guarantees.pdfStructure = 'passed'
  ready.pages[0] = {
    ...ready.pages[0],
    state: 'candidate-ready',
    requestHash: 'b'.repeat(64),
    responseHash: 'c'.repeat(64),
    candidateHash: 'd'.repeat(64)
  }

  assert.deepEqual(translationJobControls(ready, false, true), {
    canCancel: true,
    canRetry: false,
    canDiscard: true,
    canApply: true
  })
  assert.equal(ready.state, 'ready')
  assert.equal(ready.pages[0].state, 'candidate-ready')
})

test('an applied job no longer offers a misleading discard action', () => {
  const applied = manifest()
  applied.state = 'applied'
  applied.pages[0].state = 'accepted'

  assert.deepEqual(translationJobControls(applied, false, true), {
    canCancel: false,
    canRetry: false,
    canDiscard: false,
    canApply: false
  })
})

test('the job-scoped response cache rejects bytes that do not attest their response hash', async () => {
  const bytes = new TextEncoder().encode('{"replacements":[]}')

  assert.equal(await validatedResponseCacheEntry('a'.repeat(64), 'b'.repeat(64), bytes), null)
})

test('the translation work surface exposes explicit actions and accessible live status', () => {
  const panel = fs.readFileSync(
    new URL('../src/renderer/src/components/translation/TranslationPanel.tsx', import.meta.url),
    'utf8'
  )
  const badge = fs.readFileSync(
    new URL('../src/renderer/src/components/translation/GuaranteeBadge.tsx', import.meta.url),
    'utf8'
  )
  const source = `${panel}\n${badge}`

  for (const label of [
    'Cancel',
    'Retry failed',
    'Discard',
    'Apply all accepted pages',
    'PDF structure passed',
    'Layout review advised',
    'Linguistic review not performed'
  ]) {
    assert.match(source, new RegExp(label))
  }
  assert.match(panel, /aria-live=/)
  assert.match(panel, /document content is sent to the configured provider/i)
  assert.match(panel, /job\.preflight\.reviewItems\.map/)
  assert.match(panel, /issue\.message/)
  assert.match(panel, /job\.rows\.map\(\(row\) => `\$\{row\.pageId\}:\$\{row\.state\}`\)/)
  assert.doesNotMatch(source, /translation verified/i)
})

test('the narrow panel is opaque and provenance badges meet the compact target floor', () => {
  const styles = fs.readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')

  assert.match(
    styles,
    /@media \(max-width: 620px\)[\s\S]*?\.translation-panel\s*\{[\s\S]*?background: var\(--overlay-strong\)/
  )
  assert.match(styles, /\.translation-guarantee-badge\s*\{[\s\S]*?min-height: 24px/)
  assert.match(styles, /\.translation-guarantee-badge\s*\{[\s\S]*?font-size: 11px/)
})
