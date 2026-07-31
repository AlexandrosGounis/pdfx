import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { buildTranslationFixture } from './helpers/translation-fixtures.mjs'

let server
let buildEditOps
let buildPdfx
let buildTranslationExportReport
let captureTranslationExportSnapshot
let captureTranslationExportSnapshotForRuntimeMutations
let assertTranslationExportSnapshotCurrent
let createPageMutationChannel
let extractPageSegments
let loadSource
let makeManifest
let mappedDurablePageIds
let saveCapturedTranslationExport
let saveTranslatedExport
let runtimePageIdsModifiedByExport
let toExportPage
let useExport
let TranslationExportProvenanceError
let TranslationExportBlockedError

const roots = []
const openedSources = []
const originalDocument = globalThis.document
const originalDOMMatrix = globalThis.DOMMatrix
const originalFetch = globalThis.fetch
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
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const prefix = 'pdfx-assets://pdf/'
    if (url.startsWith(prefix)) {
      return new Response(fs.readFileSync(`resources/pdf/${url.slice(prefix.length)}`))
    }
    return originalFetch(input, init)
  }

  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({
    assertTranslationExportSnapshotCurrent,
    buildTranslationExportReport,
    captureTranslationExportSnapshot,
    createPageMutationChannel
  } = await server.ssrLoadModule('/src/renderer/src/translation/job.ts'))
  ;({
    runtimePageIdsModifiedByExport,
    saveCapturedTranslationExport,
    saveTranslatedExport,
    useExport,
    TranslationExportBlockedError,
    TranslationExportProvenanceError
  } = await server.ssrLoadModule('/src/renderer/src/app/useExport.ts'))
  ;({ captureTranslationExportSnapshotForRuntimeMutations, mappedDurablePageIds } =
    await server.ssrLoadModule('/src/renderer/src/app/useTranslationJob.ts'))
  ;({ buildEditOps } = await server.ssrLoadModule('/src/renderer/src/app/ai-bridge/edit-ops.ts'))
  ;({ extractPageSegments } = await server.ssrLoadModule('/src/renderer/src/ai/page-segments.ts'))
  ;({ buildPdfx } = await server.ssrLoadModule('/src/renderer/src/pdfx/build.ts'))
  ;({ loadSource, toExportPage } = await server.ssrLoadModule('/src/renderer/src/pdfx/source.ts'))
  ;({ makeManifest } = await server.ssrLoadModule('/src/renderer/src/translation/types.ts'))
})

after(async () => {
  await Promise.all(openedSources.map(({ pdf }) => pdf.destroy().catch(() => undefined)))
  await server?.close()
  await Promise.all(roots.map((root) => fsp.rm(root, { recursive: true, force: true })))
  globalThis.document = originalDocument
  globalThis.DOMMatrix = originalDOMMatrix
  globalThis.fetch = originalFetch
  globalThis.ImageData = originalImageData
  globalThis.Path2D = originalPath2D
})

async function temporaryRoot() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pdfx-export-report-'))
  roots.push(root)
  return root
}

async function zipExportDoc() {
  const bytes = Uint8Array.from(await buildTranslationFixture('second-pass-editability'))
  const loaded = await loadSource(bytes)
  openedSources.push(loaded.source)
  return [
    {
      id: 'zip-doc',
      name: 'Translated document',
      pages: [
        {
          id: 'runtime-page',
          source: loaded.source,
          pageIndex: 0,
          width: loaded.sizes[0].width,
          height: loaded.sizes[0].height
        }
      ]
    }
  ]
}

function zipTranslationSnapshot() {
  return captureTranslationExportSnapshot({
    manifest: appliedManifest({
      sourceHash: 'a'.repeat(64),
      candidateHash: 'b'.repeat(64)
    }),
    runtimePageIds: { 'durable-page': 'runtime-page' },
    modifiedAfterCheck: new Set(),
    orderedRuntimePageIds: ['runtime-page']
  })
}

function mountZipExporter({ docs, setBusy = () => undefined, flash, translationExport }) {
  let exportZip

  function Harness() {
    ;({ exportZip } = useExport(docs, {}, {}, {}, setBusy, flash, translationExport))
    return null
  }

  renderToStaticMarkup(createElement(Harness))
  return () => exportZip()
}

function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function appliedManifest({ sourceHash, candidateHash }) {
  const manifest = makeManifest({
    jobId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sourceHash,
    targetLanguage: 'fr',
    pageIds: ['durable-page'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  return {
    ...manifest,
    state: 'applied',
    guarantees: {
      pdfStructure: 'passed',
      layout: 'passed',
      linguistic: 'not-reviewed'
    },
    pages: [
      {
        ...manifest.pages[0],
        sourceHash,
        sourcePageIndex: 0,
        requestHash: 'b'.repeat(64),
        responseHash: 'c'.repeat(64),
        candidateHash,
        state: 'accepted',
        issues: []
      }
    ]
  }
}

function appliedTwoPageManifest() {
  const manifest = makeManifest({
    jobId: '11111111-2222-4333-8444-555555555555',
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds: ['durable-1', 'durable-2'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  return {
    ...manifest,
    state: 'applied',
    guarantees: {
      pdfStructure: 'passed',
      layout: 'passed',
      linguistic: 'not-reviewed'
    },
    pages: manifest.pages.map((page, index) => ({
      ...page,
      sourceHash: `${index + 2}`.repeat(64),
      sourcePageIndex: index,
      requestHash: `${index + 4}`.repeat(64),
      responseHash: `${index + 6}`.repeat(64),
      candidateHash: `${index + 8}`.repeat(64),
      state: 'accepted',
      issues: []
    }))
  }
}

async function mutatedAppliedFixture() {
  const candidateBytes = Uint8Array.from(await buildTranslationFixture('second-pass-editability'))
  const loaded = await loadSource(candidateBytes)
  openedSources.push(loaded.source)
  const page = {
    id: 'runtime-page',
    source: loaded.source,
    pageIndex: 0,
    width: loaded.sizes[0].width,
    height: loaded.sizes[0].height
  }
  const docsRef = {
    current: [{ id: 'doc', name: 'Recovery fixture', pages: [page] }]
  }
  const pageMutations = createPageMutationChannel()
  const runtimePageIds = { 'durable-page': 'runtime-page' }
  const modifiedAfterCheckRef = { current: new Set() }
  pageMutations.subscribe((event) => {
    const durableIds = mappedDurablePageIds(runtimePageIds, event.pageIds)
    modifiedAfterCheckRef.current = new Set([...modifiedAfterCheckRef.current, ...durableIds])
  })
  const ctx = {
    mutate: (task) => task(),
    findPage(pageId) {
      const currentPage = docsRef.current[0].pages.find(({ id }) => id === pageId)
      return currentPage ? { doc: docsRef.current[0], page: currentPage } : null
    },
    collection: {
      replacePageSource(pageId, source, pageIndex) {
        openedSources.push(source)
        docsRef.current = docsRef.current.map((doc) => ({
          ...doc,
          pages: doc.pages.map((currentPage) =>
            currentPage.id === pageId ? { ...currentPage, source, pageIndex } : currentPage
          )
        }))
        pageMutations.emit({ pageIds: [pageId], origin: 'chat' })
      }
    }
  }
  const [sourceSegment] = await extractPageSegments(page)
  assert.ok(sourceSegment)
  const outcome = await buildEditOps(ctx).replaceText('runtime-page', [
    {
      segment: sourceSegment.index,
      text: 'Texte modifié après contrôle'
    }
  ])
  assert.equal(outcome.replaced, 1)
  assert.deepEqual([...modifiedAfterCheckRef.current], ['durable-page'])

  const sourceHash = hashBytes(candidateBytes)
  const manifest = appliedManifest({
    sourceHash,
    candidateHash: sourceHash
  })
  const snapshot = captureTranslationExportSnapshot({
    manifest,
    runtimePageIds,
    modifiedAfterCheck: modifiedAfterCheckRef.current,
    orderedRuntimePageIds: ['runtime-page']
  })
  const updatedPage = docsRef.current[0].pages[0]
  const exportBytes = await buildPdfx(
    [{ name: 'Recovery fixture', pages: [toExportPage(updatedPage)] }],
    'recovery-fixture'
  )
  return { exportBytes, manifest, snapshot }
}

test('replaceText invalidates structural provenance in the immutable export report', async () => {
  const { exportBytes, manifest, snapshot } = await mutatedAppliedFixture()
  const exportHash = hashBytes(exportBytes)
  const report = buildTranslationExportReport(snapshot, exportHash)

  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(Object.isFrozen(snapshot.pages), true)
  assert.equal(Object.isFrozen(snapshot.pages[0]), true)
  assert.equal(report.sourceHash, manifest.sourceHash)
  assert.equal(report.exportHash, exportHash)
  assert.deepEqual(report.guarantees, {
    pdfStructure: 'not-checked',
    layout: 'not-checked',
    linguistic: 'not-reviewed'
  })
  assert.deepEqual(report.pages, [
    {
      exportPage: 1,
      sourceHash: manifest.pages[0].sourceHash,
      sourcePageIndex: 0,
      candidateHash: manifest.pages[0].candidateHash,
      pdfStructure: 'not-checked',
      issues: ['modified-after-check']
    }
  ])
  assert.deepEqual(report.issues, ['modified-after-check'])
  assert.equal(JSON.stringify(report).includes('runtime-page'), false)
  assert.equal(JSON.stringify(report).includes('Texte modifié'), false)
})

test('added, removed, duplicated, unmapped, or reordered export pages cannot retain passed structure', () => {
  const manifest = appliedTwoPageManifest()
  const runtimePageIds = {
    'durable-1': 'runtime-1',
    'durable-2': 'runtime-2'
  }
  const cases = [
    ['added', ['runtime-1', 'runtime-2', 'runtime-extra']],
    ['removed', ['runtime-1']],
    ['duplicated', ['runtime-1', 'runtime-1']],
    ['unmapped', ['runtime-1', 'runtime-other']],
    ['reordered', ['runtime-2', 'runtime-1']]
  ]

  for (const [name, orderedRuntimePageIds] of cases) {
    const snapshot = captureTranslationExportSnapshot({
      manifest,
      runtimePageIds,
      modifiedAfterCheck: new Set(),
      orderedRuntimePageIds
    })
    const report = buildTranslationExportReport(snapshot, 'f'.repeat(64))
    assert.equal(
      report.guarantees.pdfStructure,
      'not-checked',
      `${name} pages must invalidate aggregate structural provenance`
    )
    assert.notEqual(
      report.guarantees.layout,
      'passed',
      `${name} pages must invalidate aggregate layout provenance`
    )
  }
})

test('pre-existing marks, elements, and active forms invalidate export provenance', () => {
  const pageIds = ['durable-mark', 'durable-element', 'durable-form', 'durable-existing']
  const runtimePageIds = Object.fromEntries(
    pageIds.map((pageId) => [pageId, pageId.replace('durable', 'runtime')])
  )
  const docs = [
    {
      id: 'doc',
      name: 'Modified export',
      pages: pageIds.map((pageId) => ({
        id: runtimePageIds[pageId],
        source: { id: pageId.replace('durable', 'source') }
      }))
    }
  ]
  const modifiedRuntimePageIds = runtimePageIdsModifiedByExport(
    docs,
    {
      'runtime-mark': [{ id: 'mark' }],
      'runtime-existing': []
    },
    {
      'source-form': { name: 'Valeur active' },
      'source-existing': { name: '', selected: false }
    },
    {
      'runtime-element': [{ id: 'element' }],
      'runtime-existing': []
    }
  )
  assert.deepEqual(modifiedRuntimePageIds, ['runtime-mark', 'runtime-element', 'runtime-form'])

  const base = makeManifest({
    jobId: '77777777-2222-4333-8444-555555555555',
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds,
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  const manifest = {
    ...base,
    state: 'applied',
    guarantees: {
      pdfStructure: 'passed',
      layout: 'passed',
      linguistic: 'not-reviewed'
    },
    pages: base.pages.map((page, index) => ({
      ...page,
      sourceHash: `${index + 1}`.repeat(64),
      sourcePageIndex: index,
      requestHash: 'b'.repeat(64),
      responseHash: 'c'.repeat(64),
      candidateHash: 'd'.repeat(64),
      state: 'accepted',
      issues: []
    }))
  }
  const captured = captureTranslationExportSnapshotForRuntimeMutations({
    manifest,
    runtimePageIds,
    modifiedAfterCheck: new Set(['durable-existing']),
    modifiedRuntimePageIds,
    orderedRuntimePageIds: Object.values(runtimePageIds)
  })
  const report = buildTranslationExportReport(captured.snapshot, 'f'.repeat(64))

  assert.deepEqual([...captured.modifiedAfterCheck].sort(), [...pageIds].sort())
  assert.equal(report.guarantees.pdfStructure, 'not-checked')
  assert.equal(report.guarantees.layout, 'not-checked')
  assert.deepEqual(
    report.pages.map(({ issues }) => issues),
    pageIds.map(() => ['modified-after-check'])
  )
})

test('the exact PDF bytes are written, rehashed from disk, reported, then finalized', async () => {
  const root = await temporaryRoot()
  const { exportBytes, snapshot } = await mutatedAppliedFixture()
  const pdfPath = path.join(root, 'translated.pdf')
  const expectedHash = hashBytes(exportBytes)
  const expectedReportPath = `${pdfPath}.translation-${expectedHash}.json`
  const order = []
  let pdfPayload
  let finalized

  const result = await saveTranslatedExport({
    path: pdfPath,
    bytes: exportBytes,
    snapshot,
    async writeFile(target, bytes) {
      order.push(target === pdfPath ? 'pdf' : 'report')
      if (target === pdfPath) pdfPayload = bytes
      await fsp.writeFile(target, bytes)
      return path.basename(target)
    },
    async finalize(captured, exportHash) {
      order.push('finalize')
      finalized = { captured, exportHash }
    }
  })

  assert.equal(pdfPayload, exportBytes)
  assert.deepEqual(order, ['pdf', 'report', 'finalize'])
  assert.equal(result.exportHash, expectedHash)
  assert.equal(result.reportPath, expectedReportPath)
  assert.equal(hashBytes(await fsp.readFile(pdfPath)), expectedHash)
  const report = JSON.parse(await fsp.readFile(expectedReportPath, 'utf8'))
  assert.equal(report.exportHash, expectedHash)
  assert.equal(finalized.captured, snapshot)
  assert.equal(finalized.exportHash, expectedHash)
})

test('a blocked translation capture performs zero file writes', async () => {
  let writes = 0
  let finalized = false

  await assert.rejects(
    saveCapturedTranslationExport({
      capture: {
        kind: 'blocked',
        reason: 'Applied provenance is still being recorded.'
      },
      path: '/tmp/must-not-exist.pdf',
      bytes: new Uint8Array([1, 2, 3]),
      async writeFile() {
        writes += 1
        return 'must-not-exist.pdf'
      },
      async finalize() {
        finalized = true
      }
    }),
    (error) => {
      assert.equal(error instanceof TranslationExportBlockedError, true)
      assert.match(error.message, /still being recorded/)
      return true
    }
  )

  assert.equal(writes, 0)
  assert.equal(finalized, false)
})

test('ZIP export captures translation lineage and writes no bytes when blocked', async () => {
  const docs = await zipExportDoc()
  const previousWindow = globalThis.window
  const previousConsoleError = console.error
  let exportZip
  let captures = 0
  let writes = 0
  const flashes = []

  globalThis.window = {
    api: {
      async chooseSavePath() {
        return '/tmp/must-not-exist.zip'
      },
      async writeFile() {
        writes += 1
        return 'must-not-exist.zip'
      }
    }
  }
  console.error = () => undefined

  try {
    exportZip = mountZipExporter({
      docs,
      flash: (message) => flashes.push(message),
      translationExport: {
        captureForExport(orderedRuntimePageIds, modifiedRuntimePageIds) {
          captures += 1
          assert.deepEqual(orderedRuntimePageIds, ['runtime-page'])
          assert.deepEqual(modifiedRuntimePageIds, [])
          return {
            kind: 'blocked',
            reason: 'Applied provenance is still being recorded.'
          }
        },
        validateExport() {
          throw new Error('blocked ZIP must not validate')
        },
        async finalizeExport() {
          throw new Error('blocked ZIP must not finalize')
        }
      }
    })
    await exportZip()
  } finally {
    console.error = previousConsoleError
    globalThis.window = previousWindow
  }

  assert.deepEqual({ captures, writes }, { captures: 1, writes: 0 })
  assert.match(flashes.at(-1), /still being recorded/)
})

test('translated ZIP writes its archive and sidecar before finalizing provenance', async () => {
  const docs = await zipExportDoc()
  const snapshot = zipTranslationSnapshot()
  const previousWindow = globalThis.window
  const targetPath = '/tmp/translated.zip'
  const writes = []
  const busy = []
  const flashes = []
  let captures = 0
  let validations = 0
  let finalized

  globalThis.window = {
    api: {
      async chooseSavePath() {
        return targetPath
      },
      async writeFile(target, bytes) {
        writes.push({ target, bytes })
        return path.basename(target)
      }
    }
  }

  try {
    const exportZip = mountZipExporter({
      docs,
      setBusy: (value) => busy.push(value),
      flash: (message) => flashes.push(message),
      translationExport: {
        captureForExport() {
          captures += 1
          return { kind: 'translated', snapshot }
        },
        validateExport(captured) {
          validations += 1
          assert.equal(captured, snapshot)
        },
        async finalizeExport(captured, exportHash) {
          finalized = { captured, exportHash }
        }
      }
    })
    await exportZip()
  } finally {
    globalThis.window = previousWindow
  }

  assert.equal(captures, 1)
  assert.equal(writes.length, 2)
  assert.equal(writes[0].target, targetPath)
  const exportHash = hashBytes(writes[0].bytes)
  assert.equal(writes[1].target, `${targetPath}.translation-${exportHash}.json`)
  assert.equal(JSON.parse(new TextDecoder().decode(writes[1].bytes)).exportHash, exportHash)
  assert.equal(validations, 2)
  assert.deepEqual(finalized, { captured: snapshot, exportHash })
  assert.deepEqual(busy, [true, false])
  assert.match(flashes.at(-1), /Saved translated\.zip; translation report/)
})

test('a translated ZIP sidecar failure reports the saved archive and never finalizes', async () => {
  const docs = await zipExportDoc()
  const snapshot = zipTranslationSnapshot()
  const previousWindow = globalThis.window
  const previousConsoleError = console.error
  const targetPath = '/tmp/translated.zip'
  const writes = []
  const flashes = []
  let finalized = false

  globalThis.window = {
    api: {
      async chooseSavePath() {
        return targetPath
      },
      async writeFile(target, bytes) {
        writes.push({ target, bytes })
        if (writes.length === 2) throw new Error('sidecar disk full')
        return path.basename(target)
      }
    }
  }
  console.error = () => undefined

  try {
    const exportZip = mountZipExporter({
      docs,
      flash: (message) => flashes.push(message),
      translationExport: {
        captureForExport() {
          return { kind: 'translated', snapshot }
        },
        validateExport() {},
        async finalizeExport() {
          finalized = true
        }
      }
    })
    await exportZip()
  } finally {
    console.error = previousConsoleError
    globalThis.window = previousWindow
  }

  assert.equal(writes.length, 2)
  assert.equal(writes[0].target, targetPath)
  assert.match(writes[1].target, /^\/tmp\/translated\.zip\.translation-[a-f0-9]{64}\.json$/)
  assert.equal(finalized, false)
  assert.match(
    flashes.at(-1),
    /Saved translated\.zip, but translation provenance was not finalized/
  )
  assert.doesNotMatch(flashes.at(-1), /^Export failed$/)
})

test('a PDF write failure creates no report and never finalizes provenance', async () => {
  const root = await temporaryRoot()
  const { exportBytes, snapshot } = await mutatedAppliedFixture()
  const pdfPath = path.join(root, 'failed.pdf')
  let finalized = false

  await assert.rejects(
    saveTranslatedExport({
      path: pdfPath,
      bytes: exportBytes,
      snapshot,
      async writeFile() {
        throw new Error('disk full')
      },
      async finalize() {
        finalized = true
      }
    }),
    /disk full/
  )

  assert.equal(finalized, false)
  assert.deepEqual(await fsp.readdir(root), [])
})

test('a sidecar failure reports partial success and retains the manifest for retry', async () => {
  const root = await temporaryRoot()
  const { exportBytes, snapshot } = await mutatedAppliedFixture()
  const pdfPath = path.join(root, 'partial.pdf')
  let finalized = false

  await assert.rejects(
    saveTranslatedExport({
      path: pdfPath,
      bytes: exportBytes,
      snapshot,
      async writeFile(target, bytes) {
        if (target !== pdfPath) throw new Error('sidecar unavailable')
        await fsp.writeFile(target, bytes)
        return path.basename(target)
      },
      async finalize() {
        finalized = true
      }
    }),
    (error) => {
      assert.equal(error instanceof TranslationExportProvenanceError, true)
      assert.equal(error.pdfSaved, true)
      assert.match(error.message, /sidecar unavailable/)
      return true
    }
  )

  assert.equal(finalized, false)
  assert.equal(hashBytes(await fsp.readFile(pdfPath)), hashBytes(exportBytes))
  assert.deepEqual(await fsp.readdir(root), ['partial.pdf'])
})

test('a mutation after PDF write rejects the stale snapshot before writing its report', async () => {
  const root = await temporaryRoot()
  const { exportBytes, snapshot } = await mutatedAppliedFixture()
  const pdfPath = path.join(root, 'mutated-during-export.pdf')
  let provenanceEpoch = 1
  let latestSnapshot = snapshot
  let finalized = false

  await assert.rejects(
    saveTranslatedExport({
      path: pdfPath,
      bytes: exportBytes,
      snapshot,
      async writeFile(target, bytes) {
        await fsp.writeFile(target, bytes)
        if (target === pdfPath) {
          provenanceEpoch++
          latestSnapshot = Object.freeze({
            ...snapshot,
            provenanceEpoch
          })
        }
        return path.basename(target)
      },
      validate() {
        assertTranslationExportSnapshotCurrent(snapshot, latestSnapshot)
      },
      async finalize() {
        finalized = true
      }
    }),
    (error) => {
      assert.equal(error instanceof TranslationExportProvenanceError, true)
      assert.equal(error.pdfSaved, true)
      assert.match(error.message, /provenance changed during export/)
      return true
    }
  )

  assert.equal(finalized, false)
  assert.deepEqual(await fsp.readdir(root), ['mutated-during-export.pdf'])
})

test('a finalization failure keeps the written PDF and content-addressed sidecar', async () => {
  const root = await temporaryRoot()
  const { exportBytes, snapshot } = await mutatedAppliedFixture()
  const pdfPath = path.join(root, 'pending-finalization.pdf')
  const exportHash = hashBytes(exportBytes)
  const reportName = `pending-finalization.pdf.translation-${exportHash}.json`

  await assert.rejects(
    saveTranslatedExport({
      path: pdfPath,
      bytes: exportBytes,
      snapshot,
      async writeFile(target, bytes) {
        await fsp.writeFile(target, bytes)
        return path.basename(target)
      },
      async finalize() {
        throw new Error('manifest persistence failed')
      }
    }),
    (error) => {
      assert.equal(error instanceof TranslationExportProvenanceError, true)
      assert.equal(error.pdfSaved, true)
      assert.match(error.message, /manifest persistence failed/)
      return true
    }
  )

  assert.deepEqual((await fsp.readdir(root)).sort(), ['pending-finalization.pdf', reportName])
})
