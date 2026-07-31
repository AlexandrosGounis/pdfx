import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'

let server
let abandonTranslationManifestForPreparationMutation
let acquireTranslationOperation
let applyPreparedTranslationJob
let cancelLatestTranslationJob
let captureTranslationExportState
let createTranslationOperationMutex
let createTranslationJobStore
let epochBoundManifestCallback
let makeManifest
let matchRecoverableTranslationJob
let mappedDurablePageIds
let missingMappedDurablePageIds
let navigationTrustForFrozenSource
let optimisticallyInvalidateTranslationMutation
let runTranslationOperation
let releaseTranslationOperation
let saveCapturedTranslationExport
let settlePreparationMutation
let translatePageAgainstFrozenSource
let translationGuaranteeLabels
let translationJobControls
let translationOperationStartState
let translationPageProvenance
let translationPageRows
let validatedResponseCacheEntry
let waitForActiveTranslationCancellation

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
  ;({ createTranslationJobStore } = await server.ssrLoadModule(
    '/src/main/translation-job-store.ts'
  ))
  ;({
    abandonTranslationManifestForPreparationMutation,
    acquireTranslationOperation,
    cancelLatestTranslationJob,
    captureTranslationExportState,
    createTranslationOperationMutex,
    epochBoundManifestCallback,
    matchRecoverableTranslationJob,
    mappedDurablePageIds,
    missingMappedDurablePageIds,
    navigationTrustForFrozenSource,
    optimisticallyInvalidateTranslationMutation,
    runTranslationOperation,
    releaseTranslationOperation,
    settlePreparationMutation,
    translatePageAgainstFrozenSource,
    translationGuaranteeLabels,
    translationJobControls,
    translationOperationStartState,
    translationPageProvenance,
    translationPageRows,
    validatedResponseCacheEntry,
    waitForActiveTranslationCancellation
  } = await server.ssrLoadModule('/src/renderer/src/app/useTranslationJob.ts'))
  ;({ applyPreparedTranslationJob } = await server.ssrLoadModule(
    '/src/renderer/src/translation/job.ts'
  ))
  ;({ saveCapturedTranslationExport } = await server.ssrLoadModule(
    '/src/renderer/src/app/useExport.ts'
  ))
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

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function persistReadyManifest(store, candidateBytes) {
  const preflight = manifest()
  const sourceBytes = new Uint8Array([1, 2, 3])
  const sourceHash = createHash('sha256').update(sourceBytes).digest('hex')
  const candidateHash = createHash('sha256').update(candidateBytes).digest('hex')
  const running = structuredClone(preflight)
  running.state = 'running'
  running.pages[0].sourceHash = sourceHash
  running.pages[0].sourcePageIndex = 0
  const translated = structuredClone(running)
  translated.pages[0].state = 'translated'
  translated.pages[0].requestHash = 'b'.repeat(64)
  translated.pages[0].responseHash = 'c'.repeat(64)
  const ready = structuredClone(translated)
  ready.state = 'ready'
  ready.guarantees.pdfStructure = 'passed'
  ready.guarantees.layout = 'passed'
  ready.pages[0].state = 'candidate-ready'
  ready.pages[0].candidateHash = candidateHash

  await store.writeManifest(preflight)
  await store.writeManifest(running)
  await store.writeManifest(translated)
  await store.writeManifest(ready)
  return { candidateHash, ready, running, translated }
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

test('a checked mutation invalidates Apply synchronously and Apply cannot erase that invalidation', () => {
  const ready = manifest()
  ready.state = 'ready'
  ready.guarantees.pdfStructure = 'passed'
  ready.guarantees.layout = 'passed'
  ready.pages[0] = {
    ...ready.pages[0],
    state: 'candidate-ready',
    requestHash: 'b'.repeat(64),
    responseHash: 'c'.repeat(64),
    candidateHash: 'd'.repeat(64)
  }

  const invalidated = optimisticallyInvalidateTranslationMutation(ready, ['page-1'], new Set())

  assert.equal(ready.state, 'ready')
  assert.equal(invalidated.manifest.state, 'failed')
  assert.equal(invalidated.manifest.pages[0].candidateHash, undefined)
  assert.equal(invalidated.manifest.pages[0].issues[0].code, 'modified-after-check')
  assert.deepEqual([...invalidated.modifiedAfterCheck], ['page-1'])
  assert.equal(translationJobControls(invalidated.manifest, false).canApply, false)

  const applyStart = translationOperationStartState(
    'apply',
    invalidated.manifest,
    invalidated.modifiedAfterCheck
  )

  assert.equal(applyStart.manifest, invalidated.manifest)
  assert.deepEqual([...applyStart.modifiedAfterCheck], ['page-1'])
  assert.equal(translationJobControls(applyStart.manifest, false).canApply, false)
  assert.deepEqual(
    [
      ...translationOperationStartState(
        'prepare',
        invalidated.manifest,
        invalidated.modifiedAfterCheck
      ).modifiedAfterCheck
    ],
    []
  )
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

test('a source identity changed after preflight is rejected before a provider call', async () => {
  let providerCalls = 0
  const frozen = [
    {
      pageId: 'durable-page',
      runtimePageId: 'runtime-page',
      sourceHash: 'a'.repeat(64),
      sourcePageIndex: 0,
      revision: 'source-before'
    }
  ]

  for (const current of [
    {
      sourceHash: 'b'.repeat(64),
      sourcePageIndex: 0,
      revision: 'source-before'
    },
    {
      sourceHash: 'a'.repeat(64),
      sourcePageIndex: 1,
      revision: 'source-before'
    },
    {
      sourceHash: 'a'.repeat(64),
      sourcePageIndex: 0,
      revision: 'source-after'
    }
  ]) {
    await assert.rejects(
      () =>
        translatePageAgainstFrozenSource({
          pageId: 'durable-page',
          sourceIdentities: frozen,
          readCurrent: async () => current,
          signal: new AbortController().signal,
          translate: async () => {
            providerCalls += 1
            return {
              requestHash: 'c'.repeat(64),
              responseHash: 'd'.repeat(64),
              replacements: []
            }
          }
        }),
      /changed after preflight.*durable-page/i
    )
  }
  assert.equal(providerCalls, 0)
})

test('navigation trust is frozen with the exact source identity', () => {
  const identity = {
    pageId: 'durable-page',
    runtimePageId: 'runtime-page',
    sourceHash: 'a'.repeat(64),
    sourcePageIndex: 1,
    revision: 'trusted-candidate',
    navigationTrusted: true
  }
  assert.equal(
    navigationTrustForFrozenSource(
      {
        pageId: identity.pageId,
        sourceHash: identity.sourceHash,
        sourcePageIndex: identity.sourcePageIndex
      },
      [identity]
    ),
    true
  )
  assert.throws(
    () =>
      navigationTrustForFrozenSource(
        {
          pageId: identity.pageId,
          sourceHash: 'b'.repeat(64),
          sourcePageIndex: identity.sourcePageIndex
        },
        [identity]
      ),
    /frozen translation identity/i
  )
})

test('apply recovery bypasses preflight identities and finalizes current candidates without a second batch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfx-task8-apply-recovery-'))
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:00:00Z'))
  try {
    const candidateBytes = new Uint8Array([9, 8, 7])
    const { candidateHash, ready } = await persistReadyManifest(store, candidateBytes)
    let identityReads = 0
    let applyBatches = 0

    const applied = await runTranslationOperation({
      operation: 'apply',
      incoming: ready,
      sourceIdentities: [
        {
          pageId: 'page-1',
          runtimePageId: 'runtime-page-1',
          sourceHash: 'f'.repeat(64),
          sourcePageIndex: 99,
          revision: 'obsolete-preflight-source'
        }
      ],
      readCurrentIdentity: async () => {
        identityReads += 1
        throw new Error('apply must not consult preflight source identities')
      },
      deps: {
        async translatePage() {
          throw new Error('apply must not call the provider')
        },
        async buildCandidate() {
          throw new Error('apply must not rebuild candidates')
        },
        persist: (next) => store.writeManifest(next),
        async applyBatch() {
          applyBatches += 1
        },
        async readCurrentPage() {
          return {
            bytes: candidateBytes,
            pageIndex: 0,
            revision: `candidate:${candidateHash}`
          }
        },
        artifacts: {
          async write() {
            throw new Error('apply recovery must not stage artifacts')
          },
          async read() {
            return null
          }
        }
      },
      signal: new AbortController().signal,
      onChange() {}
    })

    assert.equal(identityReads, 0)
    assert.equal(applyBatches, 0)
    assert.equal(applied.state, 'applied')
    assert.equal((await store.readManifest(ready.jobId)).state, 'applied')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('visible candidates block ordinary export until applied persistence can be retried', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfx-visible-apply-lineage-'))
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:00:00Z'))
  try {
    const sourceBytes = new Uint8Array([1, 2, 3])
    const candidateBytes = new Uint8Array([9, 8, 7])
    const { candidateHash, ready } = await persistReadyManifest(store, candidateBytes)
    const enteredPersist = deferred()
    const releasePersist = deferred()
    let current = {
      bytes: sourceBytes,
      pageIndex: 0,
      revision: 'source-original'
    }
    let visibleAppliedJobId = null
    let applyBatches = 0
    let rejectAppliedPersist = true
    const deps = {
      async translatePage() {
        throw new Error('apply must not call the provider')
      },
      async buildCandidate() {
        throw new Error('apply must not rebuild candidates')
      },
      async persist(next) {
        if (next.state !== 'applied') return
        enteredPersist.resolve()
        await releasePersist.promise
        if (rejectAppliedPersist) throw new Error('applied manifest disk rejected')
      },
      async applyBatch() {
        applyBatches += 1
        current = {
          bytes: candidateBytes,
          pageIndex: 0,
          revision: `candidate:${candidateHash}`
        }
      },
      onCandidatesVisible(next) {
        visibleAppliedJobId = next.jobId
      },
      async readCurrentPage() {
        return current
      },
      artifacts: {
        async write() {
          throw new Error('apply must not stage artifacts')
        },
        async read(hash, kind) {
          return hash === candidateHash && kind === 'candidate.pdf' ? candidateBytes : null
        }
      }
    }

    const firstApply = applyPreparedTranslationJob(
      ready,
      deps,
      new AbortController().signal,
      () => {}
    )
    await enteredPersist.promise

    assert.equal(
      captureTranslationExportState({
        manifest: ready,
        visibleAppliedJobId,
        runtimePageIds: { 'page-1': 'runtime-page-1' },
        modifiedAfterCheck: new Set(),
        modifiedRuntimePageIds: [],
        orderedRuntimePageIds: ['runtime-page-1']
      }).kind,
      'blocked'
    )
    const unrelated = structuredClone(ready)
    unrelated.jobId = '11111111-2222-4333-8444-555555555555'
    assert.equal(
      captureTranslationExportState({
        manifest: unrelated,
        visibleAppliedJobId,
        runtimePageIds: { 'page-1': 'runtime-page-1' },
        modifiedAfterCheck: new Set(),
        modifiedRuntimePageIds: [],
        orderedRuntimePageIds: ['runtime-page-1']
      }).kind,
      'blocked'
    )
    assert.deepEqual(translationJobControls(ready, false, true, true), {
      canCancel: false,
      canRetry: false,
      canDiscard: false,
      canApply: true
    })

    releasePersist.resolve()
    await assert.rejects(firstApply, /applied manifest disk rejected/)
    assert.equal(
      captureTranslationExportState({
        manifest: ready,
        visibleAppliedJobId,
        runtimePageIds: { 'page-1': 'runtime-page-1' },
        modifiedAfterCheck: new Set(),
        modifiedRuntimePageIds: [],
        orderedRuntimePageIds: ['runtime-page-1']
      }).kind,
      'blocked'
    )

    rejectAppliedPersist = false
    const applied = await applyPreparedTranslationJob(
      ready,
      { ...deps, persist: async () => {} },
      new AbortController().signal,
      () => {}
    )
    const capture = captureTranslationExportState({
      manifest: applied,
      visibleAppliedJobId,
      runtimePageIds: { 'page-1': 'runtime-page-1' },
      modifiedAfterCheck: new Set(),
      modifiedRuntimePageIds: [],
      orderedRuntimePageIds: ['runtime-page-1']
    })

    assert.equal(applyBatches, 1)
    assert.equal(capture.kind, 'translated')
    assert.equal(capture.snapshot.jobId, ready.jobId)
    const writes = []
    let finalized = false
    const saved = await saveCapturedTranslationExport({
      capture,
      path: '/tmp/retried-translation.pdf',
      bytes: new Uint8Array([4, 5, 6]),
      async writeFile(target) {
        writes.push(target)
        return path.basename(target)
      },
      async finalize() {
        finalized = true
      }
    })
    assert.equal(saved.kind, 'translated')
    assert.equal(writes.length, 2)
    assert.match(writes[1], /retried-translation\.pdf\.translation-[a-f0-9]{64}\.json$/)
    assert.equal(finalized, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('cancel waits for late durable progress, cancels it once, and cleans staged candidates', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfx-task8-cancel-latest-'))
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:00:00Z'))
  try {
    const staleUi = manifest()
    const running = structuredClone(staleUi)
    running.state = 'running'
    running.pages[0].sourceHash = '1'.repeat(64)
    running.pages[0].sourcePageIndex = 0
    await store.writeManifest(staleUi)
    await store.writeManifest(running)

    const releasePersistence = deferred()
    const candidateBytes = new Uint8Array([4, 5, 6])
    const candidateHash = createHash('sha256').update(candidateBytes).digest('hex')
    const pendingOperation = (async () => {
      await releasePersistence.promise
      const translated = structuredClone(running)
      translated.pages[0].state = 'translated'
      translated.pages[0].requestHash = '2'.repeat(64)
      translated.pages[0].responseHash = '3'.repeat(64)
      const candidateReady = structuredClone(translated)
      candidateReady.pages[0].state = 'candidate-ready'
      candidateReady.pages[0].candidateHash = candidateHash
      await store.writeManifest(translated)
      await store.writeManifest(candidateReady)
      await store.writeArtifact(
        candidateReady.jobId,
        candidateHash,
        candidateBytes,
        'candidate.pdf'
      )
    })()
    let epoch = 2
    let terminalWrites = 0
    const coordination = { current: null }
    const options = {
      epoch,
      currentEpoch: () => epoch,
      jobId: staleUi.jobId,
      pendingOperation,
      readPersisted: (jobId) => store.readManifest(jobId),
      persist: async (next) => {
        terminalWrites += 1
        await store.writeManifest(next)
      }
    }
    const firstCancel = cancelLatestTranslationJob(coordination, options)
    const repeatedCancel = cancelLatestTranslationJob(coordination, options)
    assert.equal(firstCancel, repeatedCancel)

    releasePersistence.resolve()
    const [first, repeated] = await Promise.all([firstCancel, repeatedCancel])

    assert.equal(first.state, 'cancelled')
    assert.equal(repeated.state, 'cancelled')
    assert.equal(terminalWrites, 1)
    assert.equal((await store.readManifest(staleUi.jobId)).state, 'cancelled')
    assert.equal(await store.readArtifact(staleUi.jobId, candidateHash, 'candidate.pdf'), null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('the shared operation mutex lets cancel preempt prepare without racing apply or discard', async () => {
  const mutex = createTranslationOperationMutex()
  const preparation = acquireTranslationOperation(mutex, 'prepare')
  assert.ok(preparation)

  const cancellation = acquireTranslationOperation(mutex, 'cancel')
  assert.ok(cancellation)
  releaseTranslationOperation(mutex, preparation)
  assert.equal(mutex.current, cancellation)

  const enteredPersist = deferred()
  const releasePersist = deferred()
  let applyBatches = 0
  let deletes = 0
  let candidatesVisible = false
  const active = manifest()
  const cancelPromise = cancelLatestTranslationJob(
    { current: null },
    {
      epoch: 1,
      currentEpoch: () => 1,
      jobId: active.jobId,
      pendingOperation: Promise.resolve(),
      readPersisted: async () => active,
      persist: async () => {
        enteredPersist.resolve()
        await releasePersist.promise
      }
    }
  )
  await enteredPersist.promise

  const applyLease = acquireTranslationOperation(mutex, 'apply')
  if (applyLease) {
    applyBatches += 1
    candidatesVisible = true
  }
  const discardLease = acquireTranslationOperation(mutex, 'discard')
  if (discardLease) deletes += 1

  assert.equal(applyLease, null)
  assert.equal(discardLease, null)
  assert.equal(applyBatches, 0)
  assert.equal(deletes, 0)
  assert.equal(candidatesVisible, false)

  releasePersist.resolve()
  await cancelPromise
  releaseTranslationOperation(mutex, cancellation)

  const applyAfterCancel = acquireTranslationOperation(mutex, 'apply')
  assert.ok(applyAfterCancel)
  assert.equal(acquireTranslationOperation(mutex, 'cancel'), null)
  releaseTranslationOperation(mutex, applyAfterCancel)
})

test('cancel accepts an already applied durable manifest without rewriting it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfx-task8-cancel-applied-'))
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:00:00Z'))
  try {
    const candidateBytes = new Uint8Array([7, 7, 7])
    const { ready } = await persistReadyManifest(store, candidateBytes)
    const applied = structuredClone(ready)
    applied.state = 'applied'
    applied.pages[0].state = 'accepted'
    await store.writeManifest(applied)

    let terminalWrites = 0
    const recovered = await cancelLatestTranslationJob(
      { current: null },
      {
        epoch: 3,
        currentEpoch: () => 3,
        jobId: ready.jobId,
        pendingOperation: Promise.resolve(),
        readPersisted: (jobId) => store.readManifest(jobId),
        persist: async (next) => {
          terminalWrites += 1
          await store.writeManifest(next)
        }
      }
    )

    assert.equal(recovered.state, 'applied')
    assert.equal(terminalWrites, 0)
    assert.equal((await store.readManifest(ready.jobId)).state, 'applied')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a repeated cancel contains single-flight read and persist failures while allowing retry', async () => {
  for (const failingStep of ['read', 'persist']) {
    const active = manifest()
    const coordination = { current: null }
    let reads = 0
    let persists = 0
    const options = {
      epoch: 4,
      currentEpoch: () => 4,
      jobId: active.jobId,
      pendingOperation: Promise.resolve(),
      readPersisted: async () => {
        reads += 1
        if (failingStep === 'read') throw new Error('durable read failed')
        return active
      },
      persist: async () => {
        persists += 1
        if (failingStep === 'persist') throw new Error('durable persist failed')
      }
    }

    const firstCancel = cancelLatestTranslationJob(coordination, options)
    const repeatedCancel = waitForActiveTranslationCancellation(coordination)
    const firstError = firstCancel.then(
      () => null,
      (cause) => cause
    )

    assert.ok(repeatedCancel)
    await assert.doesNotReject(repeatedCancel)
    assert.match((await firstError).message, new RegExp(`durable ${failingStep} failed`))
    assert.equal(reads, 1)
    assert.equal(persists, failingStep === 'persist' ? 1 : 0)
    assert.equal(coordination.current, null)

    const retry = await cancelLatestTranslationJob(coordination, {
      ...options,
      readPersisted: async () => active,
      persist: async () => {}
    })
    assert.equal(retry.state, 'cancelled')
    assert.equal(coordination.current, null)
  }
})

test('pending and translated mutations wait for persistence and cannot publish ready late', async () => {
  for (const state of ['pending', 'translated']) {
    const progress = manifest()
    progress.state = 'running'
    progress.pages[0].state = state
    if (state === 'translated') {
      progress.pages[0].requestHash = 'b'.repeat(64)
      progress.pages[0].responseHash = 'c'.repeat(64)
    }

    const lateReady = structuredClone(progress)
    lateReady.state = 'ready'
    lateReady.guarantees.pdfStructure = 'passed'
    lateReady.pages[0].state = 'candidate-ready'
    lateReady.pages[0].candidateHash = 'd'.repeat(64)

    let epoch = 1
    const controller = new AbortController()
    const published = []
    const persisted = []
    const persistence = deferred()
    const publishForOperation = epochBoundManifestCallback(
      1,
      () => epoch,
      controller.signal,
      (next) => published.push(next)
    )
    const pendingOperation = (async () => {
      await persistence.promise
      publishForOperation(lateReady)
    })()

    epoch = 2
    controller.abort()
    const settling = settlePreparationMutation({
      epoch: 2,
      currentEpoch: () => epoch,
      pendingOperation,
      jobId: progress.jobId,
      affectedPageIds: ['page-1'],
      fallbackManifest: progress,
      readPersisted: async () => progress,
      persist: async (next) => persisted.push(next)
    })
    persistence.resolve()
    const abandoned = await settling

    assert.equal(
      published.some((next) => next.state === 'ready'),
      false
    )
    assert.equal(abandoned.state, 'cancelled')
    assert.equal(abandoned.pages[0].state, 'failed')
    assert.equal(abandoned.pages[0].requestHash, undefined)
    assert.equal(abandoned.pages[0].responseHash, undefined)
    assert.equal(abandoned.pages[0].candidateHash, undefined)
    assert.deepEqual(abandoned.pages[0].issues, [
      {
        code: 'page-geometry',
        severity: 'blocking',
        pageId: 'page-1',
        message: 'Source page changed during translation preparation'
      }
    ])
    assert.deepEqual(persisted, [abandoned])
  }
})

test('a mapped page deletion fails preparation without inventing post-check QA', async () => {
  const progress = manifest()
  progress.state = 'running'
  const runtimeMap = { 'page-1': 'runtime-page' }
  const affected = missingMappedDurablePageIds(runtimeMap, new Set())

  assert.deepEqual(mappedDurablePageIds(runtimeMap, ['runtime-page']), ['page-1'])
  assert.deepEqual(affected, ['page-1'])

  const abandoned = abandonTranslationManifestForPreparationMutation(progress, affected)
  assert.equal(abandoned.state, 'cancelled')
  assert.equal(abandoned.pages[0].state, 'failed')
  assert.deepEqual(abandoned.pages[0].issues, [
    {
      code: 'page-geometry',
      severity: 'blocking',
      pageId: 'page-1',
      message: 'Source page changed during translation preparation'
    }
  ])
  assert.equal(abandoned.guarantees.pdfStructure, 'pending')
})

test('a late candidate snapshot is stripped when a pre-check mutation abandons preparation', async () => {
  const atMutation = manifest()
  atMutation.state = 'running'
  atMutation.pages[0].state = 'translated'
  atMutation.pages[0].requestHash = 'b'.repeat(64)
  atMutation.pages[0].responseHash = 'c'.repeat(64)
  const lateReady = structuredClone(atMutation)
  lateReady.state = 'ready'
  lateReady.guarantees.pdfStructure = 'passed'
  lateReady.pages[0].state = 'candidate-ready'
  lateReady.pages[0].candidateHash = 'd'.repeat(64)

  const persisted = []
  const abandoned = await settlePreparationMutation({
    epoch: 2,
    currentEpoch: () => 2,
    pendingOperation: Promise.resolve(),
    jobId: atMutation.jobId,
    affectedPageIds: ['page-1'],
    checkedPageIds: [],
    fallbackManifest: atMutation,
    readPersisted: async () => lateReady,
    persist: async (next) => persisted.push(next)
  })

  assert.equal(abandoned.state, 'cancelled')
  assert.equal(abandoned.pages[0].state, 'failed')
  assert.equal(abandoned.pages[0].requestHash, undefined)
  assert.equal(abandoned.pages[0].responseHash, undefined)
  assert.equal(abandoned.pages[0].candidateHash, undefined)
  assert.deepEqual(abandoned.pages[0].issues, [
    {
      code: 'page-geometry',
      severity: 'blocking',
      pageId: 'page-1',
      message: 'Source page changed during translation preparation'
    }
  ])
  assert.equal(translationPageProvenance(abandoned, 'page-1'), null)
  assert.deepEqual(persisted, [abandoned])
})

test('the real store accepts late candidate abandonment and removes its staged artifact', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfx-task8-mutation-'))
  const now = new Date('2026-07-30T09:00:00Z')
  const store = createTranslationJobStore(root, () => new Date(now))
  try {
    const preflight = manifest()
    const running = structuredClone(preflight)
    running.state = 'running'
    running.pages[0].sourceHash = '1'.repeat(64)
    running.pages[0].sourcePageIndex = 0
    const translated = structuredClone(running)
    translated.pages[0].state = 'translated'
    translated.pages[0].requestHash = '2'.repeat(64)
    translated.pages[0].responseHash = '3'.repeat(64)
    const ready = structuredClone(translated)
    ready.state = 'ready'
    ready.guarantees.pdfStructure = 'passed'
    ready.pages[0].state = 'candidate-ready'
    const candidateBytes = new Uint8Array([1])
    const candidateHash = createHash('sha256').update(candidateBytes).digest('hex')
    ready.pages[0].candidateHash = candidateHash

    await store.writeManifest(preflight)
    await store.writeManifest(running)
    await store.writeManifest(translated)
    await store.writeManifest(ready)
    await store.writeArtifact(ready.jobId, candidateHash, candidateBytes, 'candidate.pdf')

    const abandoned = await settlePreparationMutation({
      epoch: 2,
      currentEpoch: () => 2,
      pendingOperation: Promise.resolve(),
      jobId: ready.jobId,
      affectedPageIds: ['page-1'],
      checkedPageIds: [],
      fallbackManifest: translated,
      readPersisted: (jobId) => store.readManifest(jobId),
      persist: (next) => store.writeManifest(next)
    })

    assert.equal(abandoned.state, 'cancelled')
    assert.equal(abandoned.pages[0].state, 'failed')
    assert.equal(abandoned.pages[0].candidateHash, undefined)
    assert.equal(abandoned.pages[0].issues[0].code, 'page-geometry')
    assert.match(abandoned.pages[0].issues[0].message, /changed during translation preparation/i)
    assert.equal(await store.readArtifact(ready.jobId, candidateHash, 'candidate.pdf'), null)
    assert.equal((await store.readManifest(ready.jobId)).state, 'cancelled')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a repeated mutation preserves an existing modified-after-check invalidation', () => {
  const invalidated = manifest()
  invalidated.state = 'failed'
  invalidated.pages[0].state = 'failed'
  invalidated.pages[0].requestHash = 'b'.repeat(64)
  invalidated.pages[0].responseHash = 'c'.repeat(64)
  invalidated.pages[0].issues = [
    {
      code: 'modified-after-check',
      severity: 'blocking',
      pageId: 'page-1',
      message: 'Page changed after candidate checks'
    }
  ]

  const next = abandonTranslationManifestForPreparationMutation(invalidated, ['page-1'])

  assert.equal(next.state, 'failed')
  assert.deepEqual(next.pages[0].issues, invalidated.pages[0].issues)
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
