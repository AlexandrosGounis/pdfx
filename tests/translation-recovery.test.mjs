import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas'
import { PDFDocument } from 'pdf-lib'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'
import { buildTranslationFixture } from './helpers/translation-fixtures.mjs'

let server
let applyPreparedTranslationJob
let assertTranslationExportSnapshotCurrent
let buildPageCandidate
let buildPdfx
let canonicalizeJson
let captureTranslationExportSnapshot
let createDurableTranslationResponseCache
let createPageTranslator
let createTranslationJobStore
let extractPageSegments
let loadSource
let makeManifest
let matchRecoverableTranslationJob
let recordSuccessfulTranslationExport
let replacePageSourcesAtomically
let runTranslationJob
let saveTranslatedExport
let sha256
let toExportPage
let validatePageCandidate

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
    applyPreparedTranslationJob,
    assertTranslationExportSnapshotCurrent,
    captureTranslationExportSnapshot,
    recordSuccessfulTranslationExport,
    runTranslationJob
  } = await server.ssrLoadModule('/src/renderer/src/translation/job.ts'))
  ;({ createTranslationJobStore } = await server.ssrLoadModule(
    '/src/main/translation-job-store.ts'
  ))
  ;({ createPageTranslator } = await server.ssrLoadModule(
    '/src/renderer/src/translation/provider.ts'
  ))
  ;({ buildPageCandidate } = await server.ssrLoadModule(
    '/src/renderer/src/translation/candidate.ts'
  ))
  ;({ canonicalizeJson, sha256 } = await server.ssrLoadModule(
    '/src/renderer/src/translation/hash.ts'
  ))
  ;({ makeManifest } = await server.ssrLoadModule('/src/renderer/src/translation/types.ts'))
  ;({ createDurableTranslationResponseCache, matchRecoverableTranslationJob } =
    await server.ssrLoadModule('/src/renderer/src/app/useTranslationJob.ts'))
  ;({ replacePageSourcesAtomically } = await server.ssrLoadModule(
    '/src/renderer/src/app/useCollection.ts'
  ))
  ;({ validatePageCandidate } = await server.ssrLoadModule(
    '/src/renderer/src/translation/candidate.ts'
  ))
  ;({ extractPageSegments } = await server.ssrLoadModule('/src/renderer/src/ai/page-segments.ts'))
  ;({ buildPdfx } = await server.ssrLoadModule('/src/renderer/src/pdfx/build.ts'))
  ;({ loadSource, toExportPage } = await server.ssrLoadModule('/src/renderer/src/pdfx/source.ts'))
  ;({ saveTranslatedExport } = await server.ssrLoadModule('/src/renderer/src/app/useExport.ts'))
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
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pdfx-recovery-'))
  roots.push(root)
  return root
}

function translationCacheArtifacts(store) {
  return {
    writeArtifact(jobId, hash, kind, bytes) {
      return store.writeArtifact(jobId, hash, bytes, kind)
    },
    readArtifact(jobId, hash, kind) {
      return store.readArtifact(jobId, hash, kind)
    }
  }
}

function cacheManifest(jobId) {
  return makeManifest({
    jobId,
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds: ['page-1'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
}

function durableTranslationCache(store, manifest) {
  return createDurableTranslationResponseCache(
    manifest.jobId,
    () => manifest,
    translationCacheArtifacts(store)
  )
}

async function prepareCacheJob(root, jobId) {
  const manifest = cacheManifest(jobId)
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  await store.writeManifest(manifest)
  return { manifest, store, cache: durableTranslationCache(store, manifest) }
}

function encodedTranslationResponse(text) {
  return new TextEncoder().encode(canonicalizeJson({ replacements: [{ segment: 0, text }] }))
}

async function translateThroughCache(cache, plan, text, onProviderCall) {
  const translator = createPageTranslator({
    model: 'mock:translation',
    cache,
    generateObject: async () => {
      onProviderCall()
      return { replacements: [{ segment: 0, text }] }
    },
    sleep: async () => {}
  })
  return translator.translatePage(plan, 'page-1', translator.signal)
}

function segment(text) {
  return {
    family: 'sans',
    bold: false,
    italic: false,
    condensed: false,
    fontName: 'DejaVu Sans',
    index: 0,
    line: 0,
    block: 0,
    text,
    rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.1 },
    fontSize: 12,
    widthPts: 120,
    baselineX: 0.1,
    baselineY: 0.18
  }
}

async function candidateFromBytes(pageId, bytes) {
  const loaded = await loadSource(bytes)
  const responseBytes = new TextEncoder().encode(canonicalizeJson({ replacements: [] }))
  try {
    return {
      sourceBytes: bytes,
      candidate: await validatePageCandidate({
        pageId,
        entry: {
          id: pageId,
          source: loaded.source,
          pageIndex: 0,
          width: 200,
          height: 100
        },
        segments: [],
        response: {
          requestHash: await sha256(`candidate-request:${pageId}`),
          responseHash: await sha256(responseBytes),
          replacements: []
        },
        candidateBytes: bytes,
        diagnostics: {
          minimumScale: 1,
          fallbackSegments: [],
          unresolvedSegments: []
        }
      })
    }
  } finally {
    await loaded.source.pdf.destroy()
  }
}

async function eligibleCandidate(pageId) {
  const pdf = await PDFDocument.create()
  pdf.setTitle(pageId)
  pdf.addPage([200, 100])
  return candidateFromBytes(pageId, Uint8Array.from(await pdf.save()))
}

function recoveryPlan(sourceHash, pageIds) {
  return {
    sourceHash,
    targetLanguage: 'fr',
    protectedTokens: [],
    repeatedTerms: [],
    pages: pageIds.map((pageId) => ({
      pageId,
      kind: 'text-native',
      segments: [segment(`Source ${pageId}`)]
    }))
  }
}

function createRuntime({
  store,
  incoming,
  plan,
  candidates,
  currentPages,
  runtimePageIds,
  providerCalls,
  crashAfterPage2 = false
}) {
  let currentManifest = structuredClone(incoming)
  let crashInjected = false
  const translator = createPageTranslator({
    model: 'mock:translation',
    cache: {
      async read(requestHash) {
        const page = currentManifest.pages.find(
          (candidate) =>
            candidate.requestHash === requestHash && candidate.responseHash !== undefined
        )
        if (!page?.responseHash) return null
        const bytes = await store.readArtifact(incoming.jobId, page.responseHash, 'response.json')
        return bytes
          ? {
              requestHash,
              responseHash: page.responseHash,
              bytes
            }
          : null
      },
      async write(_requestHash, responseHash, bytes) {
        await store.writeArtifact(incoming.jobId, responseHash, bytes, 'response.json')
      }
    },
    generateObject: async ({ prompt }) => {
      const request = JSON.parse(prompt)
      providerCalls.push(request.page.pageId)
      return {
        replacements: [{ segment: 0, text: `Traduit ${request.page.pageId}` }]
      }
    },
    sleep: async () => {}
  })

  const deps = {
    translatePage(pageId, signal) {
      return translator.translatePage(plan, pageId, signal)
    },
    async buildCandidate(pageId) {
      return candidates.get(pageId).candidate
    },
    async persist(next) {
      await store.writeManifest(next)
      currentManifest = structuredClone(next)
      if (
        crashAfterPage2 &&
        !crashInjected &&
        next.pages[0].state === 'candidate-ready' &&
        next.pages[1].state === 'candidate-ready' &&
        next.pages[2].state === 'pending'
      ) {
        crashInjected = true
        throw new Error('forced process loss after durable page 2')
      }
    },
    async applyBatch() {
      assert.fail('preparation must not apply candidates')
    },
    async readCurrentPage(pageId) {
      const runtimePageId = runtimePageIds[pageId]
      const current = currentPages.get(runtimePageId)
      return current
        ? {
            bytes: Uint8Array.from(current.bytes),
            pageIndex: current.pageIndex,
            revision: current.revision
          }
        : null
    },
    artifacts: {
      write(hash, kind, bytes) {
        return store.writeArtifact(incoming.jobId, hash, bytes, kind)
      },
      read(hash, kind) {
        return store.readArtifact(incoming.jobId, hash, kind)
      }
    }
  }

  return {
    deps,
    onChange(next) {
      currentManifest = structuredClone(next)
    }
  }
}

async function visualPlan(sourceHash, pageIds, sourcePages) {
  const pages = []
  for (const pageId of pageIds) {
    const sourcePage = sourcePages.get(pageId)
    const bytes = Uint8Array.from(sourcePage.bytes)
    const loaded = await loadSource(bytes)
    try {
      const entry = {
        id: pageId,
        source: loaded.source,
        pageIndex: sourcePage.pageIndex,
        width: loaded.sizes[sourcePage.pageIndex].width,
        height: loaded.sizes[sourcePage.pageIndex].height
      }
      const segments = await extractPageSegments(entry)
      assert.ok(segments.length > 0, `${pageId} must remain text-native`)
      pages.push({ pageId, kind: 'text-native', segments })
    } finally {
      await loaded.source.pdf.destroy()
    }
  }
  return {
    sourceHash,
    targetLanguage: 'fr',
    protectedTokens: [],
    repeatedTerms: [],
    pages
  }
}

async function combineFixturePages(pageIds, fixtureNames) {
  const combined = await PDFDocument.create()
  for (const pageId of pageIds) {
    const fixture = await PDFDocument.load(await buildTranslationFixture(fixtureNames[pageId]))
    const [page] = await combined.copyPages(fixture, [0])
    combined.addPage(page)
  }
  return Uint8Array.from(await combined.save())
}

async function visualCollectionState(sourceBytes, pageIds, runtimePageIds) {
  const loaded = await loadSource(Uint8Array.from(sourceBytes))
  return {
    source: loaded.source,
    docs: [
      {
        id: 'visual-doc',
        name: 'Translation recovery QA',
        pages: pageIds.map((pageId, pageIndex) => ({
          id: runtimePageIds[pageId],
          source: loaded.source,
          pageIndex,
          width: loaded.sizes[pageIndex].width,
          height: loaded.sizes[pageIndex].height
        }))
      }
    ]
  }
}

function translatedFixtureReplacements(pageId, segments) {
  if (pageId === 'multi-run') {
    return segments.map(({ segment, text }, index) => ({
      segment,
      text:
        segments.length === 1
          ? 'Métrique principale secondaire'
          : index === 0
            ? 'Métrique'
            : index === 1
              ? 'principale'
              : 'secondaire'
    }))
  }
  if (pageId === 'accent') {
    return segments.map(({ segment }) => ({
      segment,
      text: 'Débridement et sécurité renforcée'
    }))
  }
  return segments.map(({ segment, text }) => ({
    segment,
    text: text.trim() === '5' ? '5' : 'réparties en 2 catégories'
  }))
}

function createVisualRuntime({
  store,
  incoming,
  plan,
  collectionState,
  runtimePageIds,
  providerCalls,
  undoEntries,
  crashAfterPage2 = false
}) {
  let currentManifest = structuredClone(incoming)
  let crashInjected = false
  const translator = createPageTranslator({
    model: 'mock:visual-translation',
    cache: {
      async read(requestHash) {
        const page = currentManifest.pages.find(
          (candidate) =>
            candidate.requestHash === requestHash && candidate.responseHash !== undefined
        )
        if (!page?.responseHash) return null
        const bytes = await store.readArtifact(incoming.jobId, page.responseHash, 'response.json')
        return bytes
          ? {
              requestHash,
              responseHash: page.responseHash,
              bytes
            }
          : null
      },
      async write(_requestHash, responseHash, bytes) {
        await store.writeArtifact(incoming.jobId, responseHash, bytes, 'response.json')
      }
    },
    generateObject: async ({ prompt }) => {
      const request = JSON.parse(prompt)
      providerCalls.push(request.page.pageId)
      return {
        replacements: translatedFixtureReplacements(request.page.pageId, request.page.segments)
      }
    },
    sleep: async () => {}
  })

  const deps = {
    translatePage(pageId, signal) {
      return translator.translatePage(plan, pageId, signal)
    },
    async buildCandidate(pageId, response) {
      const record = currentManifest.pages.find((page) => page.pageId === pageId)
      const planned = plan.pages.find((page) => page.pageId === pageId)
      assert.ok(record)
      assert.ok(planned)
      assert.equal(Number.isInteger(record.sourcePageIndex), true)
      const sourceBytes = await store.readArtifact(incoming.jobId, record.sourceHash, 'source.pdf')
      assert.ok(sourceBytes)
      const loaded = await loadSource(sourceBytes)
      try {
        return buildPageCandidate({
          pageId,
          entry: {
            id: pageId,
            source: loaded.source,
            pageIndex: record.sourcePageIndex,
            width: loaded.sizes[record.sourcePageIndex].width,
            height: loaded.sizes[record.sourcePageIndex].height
          },
          segments: planned.segments,
          response
        })
      } finally {
        await loaded.source.pdf.destroy()
      }
    },
    async persist(next) {
      await store.writeManifest(next)
      currentManifest = structuredClone(next)
      if (
        crashAfterPage2 &&
        !crashInjected &&
        next.pages[0].state === 'candidate-ready' &&
        next.pages[1].state === 'candidate-ready' &&
        next.pages[2].state === 'pending'
      ) {
        crashInjected = true
        throw new Error('forced visual process loss after durable page 2')
      }
    },
    async applyBatch(candidates, expectedSources) {
      const loadedCandidates = await Promise.all(
        candidates.map((candidate) => loadSource(candidate.bytes))
      )
      for (const loaded of loadedCandidates) openedSources.push(loaded.source)
      const replacements = candidates.map((candidate, index) => ({
        pageId: runtimePageIds[candidate.pageId],
        source: loadedCandidates[index].source,
        pageIndex: 0
      }))
      const runtimeExpectedSources = expectedSources.map((expected) => ({
        ...expected,
        pageId: runtimePageIds[expected.pageId]
      }))
      replacePageSourcesAtomically(
        collectionState.docs,
        replacements,
        (entry) => undoEntries.push(entry),
        (next) => {
          collectionState.docs = next
        },
        undefined,
        {
          expectedSources: runtimeExpectedSources,
          emitMutation: false
        }
      )
      for (const expected of runtimeExpectedSources) {
        const current = collectionState.docs
          .flatMap((doc) => doc.pages)
          .find((page) => page.id === expected.pageId)
        assert.ok(current)
        assert.equal(current.pageIndex, 0)
      }
    },
    async readCurrentPage(pageId) {
      const runtimePageId = runtimePageIds[pageId]
      const current = collectionState.docs
        .flatMap((doc) => doc.pages)
        .find((page) => page.id === runtimePageId)
      return current
        ? {
            bytes: Uint8Array.from(current.source.bytes),
            pageIndex: current.pageIndex,
            revision: current.source.id
          }
        : null
    },
    artifacts: {
      write(hash, kind, bytes) {
        return store.writeArtifact(incoming.jobId, hash, bytes, kind)
      },
      read(hash, kind) {
        return store.readArtifact(incoming.jobId, hash, kind)
      }
    }
  }

  return {
    deps,
    onChange(next) {
      currentManifest = structuredClone(next)
    }
  }
}

test('a forced restart after durable page 2 resumes with one provider call for page 3', async () => {
  const root = await temporaryRoot()
  const pageIds = ['page-1', 'page-2', 'page-3']
  let firstCandidates = new Map(
    await Promise.all(pageIds.map(async (pageId) => [pageId, await eligibleCandidate(pageId)]))
  )
  const sourceHash = await sha256(
    canonicalizeJson(
      await Promise.all(
        pageIds.map(async (pageId) => ({
          sourceHash: await sha256(firstCandidates.get(pageId).sourceBytes),
          sourcePageIndex: 0
        }))
      )
    )
  )
  let firstPlan = recoveryPlan(sourceHash, pageIds)
  const incoming = makeManifest({
    jobId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sourceHash,
    targetLanguage: 'fr',
    pageIds,
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  let firstCurrentPages = new Map(
    pageIds.map((pageId) => [
      `first-${pageId}`,
      {
        bytes: firstCandidates.get(pageId).sourceBytes,
        pageIndex: 0,
        revision: `first-revision-${pageId}`
      }
    ])
  )
  let firstRuntimeIds = Object.fromEntries(pageIds.map((pageId) => [pageId, `first-${pageId}`]))
  const providerCalls = []

  {
    const firstStore = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
    await firstStore.writeManifest(incoming)
    const firstRuntime = createRuntime({
      store: firstStore,
      incoming,
      plan: firstPlan,
      candidates: firstCandidates,
      currentPages: firstCurrentPages,
      runtimePageIds: firstRuntimeIds,
      providerCalls,
      crashAfterPage2: true
    })

    await assert.rejects(
      runTranslationJob(
        incoming,
        firstRuntime.deps,
        new AbortController().signal,
        firstRuntime.onChange
      ),
      /forced process loss after durable page 2/
    )
  }
  firstCandidates = null
  firstPlan = null
  firstCurrentPages = null
  firstRuntimeIds = null

  const restartedStore = createTranslationJobStore(root, () => new Date('2026-07-30T09:06:00Z'))
  const persisted = await restartedStore.readManifest(incoming.jobId)
  assert.ok(persisted)
  assert.deepEqual(
    persisted.pages.map(({ state }) => state),
    ['candidate-ready', 'candidate-ready', 'pending']
  )
  assert.deepEqual(providerCalls, ['page-1', 'page-2'])
  for (const page of persisted.pages.slice(0, 2)) {
    assert.ok(page.responseHash)
    assert.ok(page.candidateHash)
    assert.ok(
      await restartedStore.readArtifact(persisted.jobId, page.responseHash, 'response.json')
    )
    assert.ok(
      await restartedStore.readArtifact(persisted.jobId, page.candidateHash, 'candidate.pdf')
    )
  }

  const restartedSourceBytes = new Map(
    await Promise.all(
      persisted.pages.map(async (page) => {
        const bytes = await restartedStore.readArtifact(
          persisted.jobId,
          page.sourceHash,
          'source.pdf'
        )
        assert.ok(bytes)
        return [page.pageId, bytes]
      })
    )
  )
  const restartedCandidates = new Map(
    await Promise.all(
      pageIds.map(async (pageId) => [
        pageId,
        await candidateFromBytes(pageId, restartedSourceBytes.get(pageId))
      ])
    )
  )
  const restartedPlan = recoveryPlan(persisted.sourceHash, pageIds)
  const restartedCurrentPages = new Map(
    pageIds.map((pageId) => [
      `restarted-${pageId}`,
      {
        bytes: Uint8Array.from(restartedSourceBytes.get(pageId)),
        pageIndex: 0,
        revision: `restarted-revision-${pageId}`
      }
    ])
  )
  const recoveryMatch = matchRecoverableTranslationJob(
    persisted,
    await Promise.all(
      [...restartedCurrentPages].map(async ([pageId, page]) => ({
        pageId,
        sourceHash: await sha256(page.bytes),
        sourcePageIndex: page.pageIndex
      }))
    )
  )
  assert.equal(recoveryMatch.resumable, true)
  assert.deepEqual(recoveryMatch.runtimePageIds, {
    'page-1': 'restarted-page-1',
    'page-2': 'restarted-page-2',
    'page-3': 'restarted-page-3'
  })

  const restartedRuntime = createRuntime({
    store: restartedStore,
    incoming: persisted,
    plan: restartedPlan,
    candidates: restartedCandidates,
    currentPages: restartedCurrentPages,
    runtimePageIds: recoveryMatch.runtimePageIds,
    providerCalls
  })
  const resumed = await runTranslationJob(
    persisted,
    restartedRuntime.deps,
    new AbortController().signal,
    restartedRuntime.onChange
  )

  assert.equal(resumed.state, 'ready')
  assert.deepEqual(providerCalls.slice(2), ['page-3'])
  assert.deepEqual(
    resumed.pages.map(({ state }) => state),
    ['candidate-ready', 'candidate-ready', 'candidate-ready']
  )
})

test('a provider response survives process loss before its manifest hash mapping is persisted', async () => {
  const root = await temporaryRoot()
  const jobId = '12345678-abcd-4abc-8def-123456789abc'
  const sourceHash = 'a'.repeat(64)
  const incoming = makeManifest({
    jobId,
    sourceHash,
    targetLanguage: 'fr',
    pageIds: ['page-1'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  const plan = recoveryPlan(sourceHash, ['page-1'])
  const firstStore = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  await firstStore.writeManifest(incoming)

  const durableCache = createDurableTranslationResponseCache(
    jobId,
    () => incoming,
    translationCacheArtifacts(firstStore)
  )
  let providerCalls = 0
  const firstTranslator = createPageTranslator({
    model: 'mock:translation',
    cache: {
      read: (requestHash) => durableCache.read(requestHash),
      async write(requestHash, responseHash, bytes) {
        await durableCache.write(requestHash, responseHash, bytes)
        throw new Error('forced process loss after durable cache write')
      }
    },
    generateObject: async () => {
      providerCalls++
      return { replacements: [{ segment: 0, text: 'Réponse durable' }] }
    },
    sleep: async () => {}
  })

  await assert.rejects(
    firstTranslator.translatePage(plan, 'page-1', firstTranslator.signal),
    /forced process loss after durable cache write/
  )

  const restartedStore = createTranslationJobStore(root, () => new Date('2026-07-30T09:06:00Z'))
  const unmapped = await restartedStore.readManifest(jobId)
  assert.equal(unmapped.pages[0].requestHash, undefined)
  assert.equal(unmapped.pages[0].responseHash, undefined)

  const restartedCache = createDurableTranslationResponseCache(
    jobId,
    () => unmapped,
    translationCacheArtifacts(restartedStore)
  )
  const restartedTranslator = createPageTranslator({
    model: 'mock:translation',
    cache: restartedCache,
    generateObject: async () => {
      providerCalls++
      return { replacements: [{ segment: 0, text: 'Second provider call' }] }
    },
    sleep: async () => {}
  })

  const recovered = await restartedTranslator.translatePage(
    plan,
    'page-1',
    restartedTranslator.signal
  )

  assert.equal(providerCalls, 1)
  assert.deepEqual(recovered.replacements, [{ segment: 0, text: 'Réponse durable' }])
  assert.match(recovered.requestHash, /^[a-f0-9]{64}$/)
  assert.match(recovered.responseHash, /^[a-f0-9]{64}$/)
})

test('the request-key cache rejects a different canonical response after restart', async () => {
  const root = await temporaryRoot()
  const jobId = '23456789-abcd-4abc-8def-23456789abcd'
  const { manifest, cache } = await prepareCacheJob(root, jobId)
  const plan = recoveryPlan(manifest.sourceHash, ['page-1'])
  let providerCalls = 0
  const original = await translateThroughCache(
    cache,
    plan,
    'Réponse originale',
    () => providerCalls++
  )

  const alteredBytes = encodedTranslationResponse('Réponse altérée')
  await fsp.writeFile(path.join(root, jobId, `${original.requestHash}.response.json`), alteredBytes)

  const restartedStore = createTranslationJobStore(root, () => new Date('2026-07-30T09:06:00Z'))
  const recovered = await translateThroughCache(
    durableTranslationCache(restartedStore, manifest),
    plan,
    'Réponse rappelée',
    () => providerCalls++
  )

  assert.equal(providerCalls, 2)
  assert.deepEqual(recovered.replacements, [{ segment: 0, text: 'Réponse rappelée' }])
  assert.notEqual(recovered.responseHash, await sha256(alteredBytes))
})

test('the request-key cache rejects canonical payload bytes that miss the indexed response hash', async () => {
  const root = await temporaryRoot()
  const jobId = '3456789a-bcde-4abc-8def-3456789abcde'
  const { manifest, cache } = await prepareCacheJob(root, jobId)
  const requestHash = 'b'.repeat(64)
  const responseBytes = encodedTranslationResponse('Réponse originale')
  const responseHash = await sha256(responseBytes)
  await cache.write(requestHash, responseHash, responseBytes)

  const alteredBytes = encodedTranslationResponse('Réponse altérée')
  await fsp.writeFile(path.join(root, jobId, `${responseHash}.response.json`), alteredBytes)

  const restartedStore = createTranslationJobStore(root, () => new Date('2026-07-30T09:06:00Z'))
  const restartedCache = durableTranslationCache(restartedStore, manifest)
  assert.equal(await restartedCache.read(requestHash), null)
})

test('the request-key index binds cached responses to both their job and request hash', async () => {
  const root = await temporaryRoot()
  const sourceJobId = '456789ab-cdef-4abc-8def-456789abcdef'
  const targetJobId = '56789abc-def0-4abc-8def-56789abcdef0'
  const source = await prepareCacheJob(root, sourceJobId)
  const target = await prepareCacheJob(root, targetJobId)

  const requestHash = 'b'.repeat(64)
  const responseBytes = encodedTranslationResponse('Réponse source')
  const responseHash = await sha256(responseBytes)
  await source.cache.write(requestHash, responseHash, responseBytes)

  for (const hash of [requestHash, responseHash]) {
    await fsp.copyFile(
      path.join(root, sourceJobId, `${hash}.response.json`),
      path.join(root, targetJobId, `${hash}.response.json`)
    )
  }
  assert.equal(await target.cache.read(requestHash), null)

  const foreignIndex = JSON.parse(
    await fsp.readFile(path.join(root, targetJobId, `${requestHash}.response.json`), 'utf8')
  )
  await fsp.writeFile(
    path.join(root, targetJobId, `${requestHash}.response.json`),
    canonicalizeJson({
      ...foreignIndex,
      jobId: targetJobId,
      requestHash: 'f'.repeat(64)
    })
  )
  assert.equal(await target.cache.read(requestHash), null)
})

test('the request-key cache reads legacy response-hash artifacts from a mapped manifest', async () => {
  const root = await temporaryRoot()
  const jobId = '6789abcd-ef01-4abc-8def-6789abcdef01'
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const incoming = cacheManifest(jobId)
  const running = {
    ...incoming,
    state: 'running',
    pages: incoming.pages.map((page, sourcePageIndex) => ({
      ...page,
      sourceHash: 'b'.repeat(64),
      sourcePageIndex
    }))
  }
  const requestHash = 'c'.repeat(64)
  const responseBytes = encodedTranslationResponse('Réponse ancienne')
  const responseHash = await sha256(responseBytes)
  const translated = {
    ...running,
    pages: running.pages.map((page) => ({
      ...page,
      requestHash,
      responseHash,
      state: 'translated'
    }))
  }
  await store.writeManifest(incoming)
  await store.writeManifest(running)
  await store.writeArtifact(jobId, responseHash, responseBytes, 'response.json')
  await store.writeManifest(translated)

  const cache = durableTranslationCache(store, translated)
  const recovered = await cache.read(requestHash)
  assert.equal(recovered?.requestHash, requestHash)
  assert.equal(recovered?.responseHash, responseHash)
  assert.deepEqual(recovered?.bytes, responseBytes)
})

test(
  'visual QA fixture survives restart, atomic apply, export, and provenance finalization',
  { skip: !process.env.PDFX_VISUAL_QA_DIR },
  async () => {
    const qaDirectory = process.env.PDFX_VISUAL_QA_DIR
    assert.equal(path.isAbsolute(qaDirectory), true, 'PDFX_VISUAL_QA_DIR must be absolute')
    await fsp.mkdir(qaDirectory, { recursive: true })

    const root = await temporaryRoot()
    const pageIds = ['multi-run', 'accent', 'citation']
    const fixtureNames = {
      'multi-run': 'multi-run-reflow',
      accent: 'accent-fallback',
      citation: 'superscript-citation'
    }
    const originalSourceBytes = await combineFixturePages(pageIds, fixtureNames)
    const originalPageHash = await sha256(originalSourceBytes)
    const originalSourcePages = new Map(
      pageIds.map((pageId, pageIndex) => [
        pageId,
        {
          bytes: originalSourceBytes,
          pageIndex
        }
      ])
    )
    const sourceHash = await sha256(
      canonicalizeJson(
        pageIds.map((_pageId, sourcePageIndex) => ({
          sourceHash: originalPageHash,
          sourcePageIndex
        }))
      )
    )
    const incoming = makeManifest({
      jobId: '99999999-8888-4777-8666-555555555555',
      sourceHash,
      targetLanguage: 'fr',
      pageIds,
      provider: 'mock',
      model: 'mock',
      now: new Date('2026-07-30T09:00:00Z')
    })
    const providerCalls = []
    const undoEntries = []

    let firstPlan = await visualPlan(sourceHash, pageIds, originalSourcePages)
    let firstRuntimePageIds = Object.fromEntries(
      pageIds.map((pageId) => [pageId, `first-${pageId}`])
    )
    let firstCollectionState = await visualCollectionState(
      originalSourceBytes,
      pageIds,
      firstRuntimePageIds
    )
    {
      const firstStore = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
      await firstStore.writeManifest(incoming)
      const firstRuntime = createVisualRuntime({
        store: firstStore,
        incoming,
        plan: firstPlan,
        collectionState: firstCollectionState,
        runtimePageIds: firstRuntimePageIds,
        providerCalls,
        undoEntries,
        crashAfterPage2: true
      })
      await assert.rejects(
        runTranslationJob(
          incoming,
          firstRuntime.deps,
          new AbortController().signal,
          firstRuntime.onChange
        ),
        /forced visual process loss after durable page 2/
      )
    }
    await firstCollectionState.source.pdf.destroy()
    firstPlan = null
    firstRuntimePageIds = null
    firstCollectionState = null

    const restartedStore = createTranslationJobStore(root, () => new Date('2026-07-30T09:06:00Z'))
    const persisted = await restartedStore.readManifest(incoming.jobId)
    assert.ok(persisted)
    assert.deepEqual(
      persisted.pages.map(({ state }) => state),
      ['candidate-ready', 'candidate-ready', 'pending']
    )
    assert.deepEqual(providerCalls, ['multi-run', 'accent'])

    const restartedSourcePages = new Map(
      await Promise.all(
        persisted.pages.map(async (page) => {
          const bytes = await restartedStore.readArtifact(
            persisted.jobId,
            page.sourceHash,
            'source.pdf'
          )
          assert.ok(bytes)
          return [
            page.pageId,
            {
              bytes,
              pageIndex: page.sourcePageIndex
            }
          ]
        })
      )
    )
    const restartedPlan = await visualPlan(persisted.sourceHash, pageIds, restartedSourcePages)
    const restartedRuntimePageIds = Object.fromEntries(
      pageIds.map((pageId) => [pageId, `restarted-${pageId}`])
    )
    const restartedCollectionState = await visualCollectionState(
      restartedSourcePages.get(pageIds[0]).bytes,
      pageIds,
      restartedRuntimePageIds
    )
    openedSources.push(restartedCollectionState.source)
    const recoveryMatch = matchRecoverableTranslationJob(
      persisted,
      restartedCollectionState.docs.flatMap((doc) =>
        doc.pages.map((page) => ({
          pageId: page.id,
          sourceHash: originalPageHash,
          sourcePageIndex: page.pageIndex
        }))
      )
    )
    assert.equal(recoveryMatch.resumable, true)

    const restartedRuntime = createVisualRuntime({
      store: restartedStore,
      incoming: persisted,
      plan: restartedPlan,
      collectionState: restartedCollectionState,
      runtimePageIds: recoveryMatch.runtimePageIds,
      providerCalls,
      undoEntries
    })
    const ready = await runTranslationJob(
      persisted,
      restartedRuntime.deps,
      new AbortController().signal,
      restartedRuntime.onChange
    )
    assert.equal(ready.state, 'ready')
    assert.deepEqual(providerCalls.slice(2), ['citation'])

    const applied = await applyPreparedTranslationJob(
      ready,
      restartedRuntime.deps,
      new AbortController().signal,
      restartedRuntime.onChange
    )
    assert.equal(applied.state, 'applied')
    assert.deepEqual(
      applied.pages.map(({ state }) => state),
      ['accepted', 'accepted', 'accepted']
    )
    assert.equal(undoEntries.length, 1)
    assert.equal(undoEntries[0].action, 'page-source-batch')
    assert.equal(undoEntries[0].payload.after.length, 3)

    const exportPages = restartedCollectionState.docs.flatMap((doc) =>
      doc.pages.map((page) => toExportPage(page))
    )
    const exportBytes = await buildPdfx(
      [{ name: 'Translation recovery QA', pages: exportPages }],
      'translation-recovery-qa'
    )
    const snapshot = captureTranslationExportSnapshot({
      manifest: applied,
      runtimePageIds: recoveryMatch.runtimePageIds,
      modifiedAfterCheck: new Set(),
      orderedRuntimePageIds: pageIds.map((pageId) => recoveryMatch.runtimePageIds[pageId]),
      provenanceEpoch: 1
    })
    assert.ok(snapshot)
    const pdfPath = path.join(qaDirectory, 'translation-recovery-qa.pdf')
    const saved = await saveTranslatedExport({
      path: pdfPath,
      bytes: exportBytes,
      snapshot,
      async writeFile(target, bytes) {
        await fsp.writeFile(target, bytes)
        return path.basename(target)
      },
      validate(captured) {
        assertTranslationExportSnapshotCurrent(captured, snapshot)
      },
      finalize: (captured, exportHash) =>
        recordSuccessfulTranslationExport(captured, exportHash, (manifest) =>
          restartedStore.writeManifest(manifest)
        ).then(() => undefined)
    })

    const diskBytes = Uint8Array.from(await fsp.readFile(pdfPath))
    assert.equal(await sha256(diskBytes), saved.exportHash)
    const report = JSON.parse(await fsp.readFile(saved.reportPath, 'utf8'))
    assert.equal(report.exportHash, saved.exportHash)
    assert.equal(report.sourceHash, sourceHash)
    assert.deepEqual(
      report.pages.map(({ candidateHash }) => candidateHash),
      applied.pages.map(({ candidateHash }) => candidateHash)
    )
    assert.equal(await restartedStore.readManifest(applied.jobId), null)
    const exported = await loadSource(diskBytes)
    openedSources.push(exported.source)
    assert.equal(exported.source.pdf.numPages, 3)
    assert.equal(
      exported.sizes.every(({ width, height }) => width > 0 && height > 0),
      true
    )

    console.log(
      JSON.stringify({
        visualQaDirectory: qaDirectory,
        pdfPath,
        reportPath: saved.reportPath,
        sourceHash,
        candidateHashes: applied.pages.map(({ candidateHash }) => candidateHash),
        exportHash: saved.exportHash,
        providerCallsBeforeRestart: providerCalls.slice(0, 2),
        providerCallsAfterRestart: providerCalls.slice(2)
      })
    )
  }
)
