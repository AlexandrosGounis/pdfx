import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

let server
let createTranslationJobStore
let makeManifest
const roots = []

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ createTranslationJobStore } = await server.ssrLoadModule(
    '/src/main/translation-job-store.ts'
  ))
  ;({ makeManifest } = await server.ssrLoadModule('/src/renderer/src/translation/types.ts'))
})

after(async () => {
  await server?.close()
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })))
})

async function temporaryRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdfx-job-store-'))
  roots.push(root)
  return root
}

async function waitUntil(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail('condition was not reached')
}

function manifestAt(jobId, createdAt = '2026-07-30T09:00:00Z') {
  return makeManifest({
    jobId,
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds: ['page-1'],
    provider: 'mock',
    model: 'mock',
    now: new Date(createdAt)
  })
}

function boundRunning(manifest) {
  return {
    ...manifest,
    state: 'running',
    pages: manifest.pages.map((page, sourcePageIndex) => ({
      ...page,
      sourceHash: 'b'.repeat(64),
      sourcePageIndex
    }))
  }
}

function readyManifest(running) {
  return {
    ...running,
    state: 'ready',
    guarantees: {
      ...running.guarantees,
      pdfStructure: 'passed',
      layout: 'passed'
    },
    pages: running.pages.map((page) => ({
      ...page,
      requestHash: 'c'.repeat(64),
      responseHash: 'd'.repeat(64),
      candidateHash: 'e'.repeat(64),
      state: 'candidate-ready',
      issues: []
    }))
  }
}

async function writeReady(store, preflight) {
  const running = boundRunning(preflight)
  const translated = {
    ...running,
    pages: running.pages.map((page) => ({
      ...page,
      requestHash: 'c'.repeat(64),
      responseHash: 'd'.repeat(64),
      state: 'translated'
    }))
  }
  const ready = readyManifest(running)
  await store.writeManifest(preflight)
  await store.writeManifest(running)
  await store.writeManifest(translated)
  await store.writeManifest({ ...ready, state: 'running' })
  await store.writeManifest(ready)
  return { running, ready }
}

test('the job store survives recreation and keeps active jobs recoverable', async () => {
  const root = await temporaryRoot()
  const activeManifest = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const candidateBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55])
  const candidateHash = 'b'.repeat(64)
  const first = createTranslationJobStore(root, () => new Date('2026-07-30T09:00:00Z'))
  await first.writeManifest(activeManifest)
  await first.writeArtifact(activeManifest.jobId, candidateHash, candidateBytes, 'candidate.pdf')

  const second = createTranslationJobStore(root, () => new Date('2026-07-30T09:01:00Z'))
  assert.equal((await second.readManifest(activeManifest.jobId)).jobId, activeManifest.jobId)
  assert.deepEqual(
    await second.readArtifact(activeManifest.jobId, candidateHash, 'candidate.pdf'),
    candidateBytes
  )

  await second.purgeExpired()
  assert.deepEqual(
    (await second.listRecoverable()).map(({ jobId }) => jobId),
    [activeManifest.jobId]
  )
})

test('purgeExpired deletes jobs 24 hours after createdAt', async () => {
  const root = await temporaryRoot()
  const expiredManifest = manifestAt('11111111-2222-4333-8444-555555555555')
  const sourceHash = 'c'.repeat(64)
  const activeStore = createTranslationJobStore(root, () => new Date('2026-07-30T09:00:00Z'))
  await activeStore.writeManifest(expiredManifest)
  await activeStore.writeArtifact(
    expiredManifest.jobId,
    sourceHash,
    new Uint8Array([1, 2, 3]),
    'source.pdf'
  )

  const store = createTranslationJobStore(root, () => new Date('2026-07-31T09:00:00Z'))
  await store.purgeExpired()

  assert.equal(await store.readManifest(expiredManifest.jobId), null)
  assert.equal(await store.readArtifact(expiredManifest.jobId, sourceHash, 'source.pdf'), null)
  assert.deepEqual(await store.listRecoverable(), [])
})

test('the main scheduler deletes an expired idle job without store activity after its deadline', async () => {
  const { createTranslationJobExpiryScheduler } = await server.ssrLoadModule(
    '/src/main/translation-job-expiry-scheduler.ts'
  )
  const root = await temporaryRoot()
  const manifest = manifestAt('77777777-8888-4999-8aaa-bbbbbbbbbbbb')
  let currentTime = new Date('2026-07-30T09:00:00Z')
  const store = createTranslationJobStore(root, () => currentTime)
  await store.writeManifest(manifest)
  await store.writeArtifact(manifest.jobId, 'c'.repeat(64), new Uint8Array([1, 2, 3]), 'source.pdf')

  let scheduled = null
  const scheduler = createTranslationJobExpiryScheduler(store, {
    now: () => currentTime.getTime(),
    setTimer(callback, delay) {
      const timer = { callback, delay }
      scheduled = timer
      return timer
    },
    clearTimer(timer) {
      if (scheduled === timer) scheduled = null
    },
    logger: {
      error() {
        assert.fail('the idle expiry sweep must not log an error')
      }
    }
  })

  scheduler.start()
  await waitUntil(() => scheduled !== null)
  assert.equal(scheduled.delay, 24 * 60 * 60 * 1000)

  currentTime = new Date(manifest.expiresAt)
  const expiryTimer = scheduled
  scheduled = null
  expiryTimer.callback()

  const jobDirectory = path.join(root, manifest.jobId)
  await waitUntil(async () => {
    try {
      await fs.access(jobDirectory)
      return false
    } catch (error) {
      if (error?.code === 'ENOENT') return true
      throw error
    }
  })
  assert.equal(scheduled, null)
  scheduler.stop()
})

test('the expiry scheduler logs failures, retries, and never overlaps sweeps', async () => {
  const { createTranslationJobExpiryScheduler } = await server.ssrLoadModule(
    '/src/main/translation-job-expiry-scheduler.ts'
  )
  let currentTime = Date.parse('2026-07-30T09:00:00Z')
  let calls = 0
  let active = 0
  let maximumActive = 0
  let releaseSecondSweep
  const secondSweepGate = new Promise((resolve) => {
    releaseSecondSweep = resolve
  })
  const store = {
    async purgeExpired() {
      calls++
      active++
      maximumActive = Math.max(maximumActive, active)
      try {
        if (calls === 1) throw new Error('forced sweep failure')
        if (calls === 2) await secondSweepGate
        return null
      } finally {
        active--
      }
    }
  }
  let scheduled = null
  const errors = []
  const scheduler = createTranslationJobExpiryScheduler(store, {
    now: () => currentTime,
    setTimer(callback, delay) {
      const timer = { callback, delay }
      scheduled = timer
      return timer
    },
    clearTimer(timer) {
      if (scheduled === timer) scheduled = null
    },
    logger: {
      error(message, error) {
        errors.push({ message, error })
      }
    }
  })

  scheduler.start()
  await waitUntil(() => scheduled !== null)
  assert.equal(scheduled.delay, 60_000)
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /purge expired translation jobs/i)
  assert.match(errors[0].error.message, /forced sweep failure/)

  currentTime += 60_000
  const retryTimer = scheduled
  scheduled = null
  retryTimer.callback()
  await waitUntil(() => calls === 2)
  scheduler.refresh()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 2)
  assert.equal(maximumActive, 1)

  releaseSecondSweep()
  await waitUntil(() => calls === 3 && active === 0)
  assert.equal(maximumActive, 1)
  assert.equal(scheduled, null)
  scheduler.stop()
})

test('the store rejects a new manifest whose creation date is in the future', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:00:00Z'))
  const futureManifest = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', '2026-07-30T09:00:01Z')

  await assert.rejects(store.writeManifest(futureManifest), /creation date cannot be in the future/)
  await assert.rejects(
    store.writeManifest({
      ...manifestAt('11111111-2222-4333-8444-555555555555'),
      expiresAt: '2026-07-31T09:00:01.000Z'
    }),
    /retention deadline must be exactly 24 hours/
  )
  assert.equal(await store.readManifest(futureManifest.jobId), null)
})

test('rewriting a job at 23 hours cannot extend its original retention window', async () => {
  const root = await temporaryRoot()
  let currentTime = new Date('2026-07-30T09:00:00Z')
  const store = createTranslationJobStore(root, () => currentTime)
  const original = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  await store.writeManifest(original)
  await store.writeArtifact(original.jobId, 'b'.repeat(64), new Uint8Array([1, 2, 3]), 'source.pdf')

  currentTime = new Date('2026-07-31T08:00:00Z')
  const refreshed = manifestAt(original.jobId, '2026-07-31T08:00:00Z')
  await assert.rejects(store.writeManifest(refreshed), /immutable translation job identity/)
  await assert.rejects(
    store.writeManifest({
      ...original,
      sourceHash: 'c'.repeat(64),
      pages: original.pages.map((page) => ({ ...page, sourceHash: 'c'.repeat(64) }))
    }),
    /immutable translation job identity/
  )
  await assert.rejects(
    store.writeManifest({ ...original, expiresAt: '2026-07-31T09:00:01.000Z' }),
    /immutable translation job identity/
  )

  currentTime = new Date('2026-07-31T09:00:00Z')
  await store.purgeExpired()
  assert.equal(await store.readManifest(original.jobId), null)
  assert.equal(await store.readArtifact(original.jobId, 'b'.repeat(64), 'source.pdf'), null)
})

test('applied and cancelled jobs immediately discard every staged artifact', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))

  for (const [index, state] of ['applied', 'cancelled'].entries()) {
    const jobId =
      index === 0 ? 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' : '11111111-2222-4333-8444-555555555555'
    const manifest = manifestAt(jobId)
    const artifacts = [
      ['b'.repeat(64), 'source.pdf'],
      ['c'.repeat(64), 'candidate.pdf'],
      ['d'.repeat(64), 'response.json']
    ]
    const ready = state === 'applied' ? (await writeReady(store, manifest)).ready : null
    if (state === 'cancelled') await store.writeManifest(manifest)
    for (const [hash, kind] of artifacts) {
      await store.writeArtifact(jobId, hash, new Uint8Array([index + 1]), kind)
    }

    await store.writeManifest(
      state === 'applied'
        ? {
            ...ready,
            state: 'applied',
            pages: ready.pages.map((page) => ({ ...page, state: 'accepted' }))
          }
        : { ...manifest, state }
    )

    assert.equal((await store.readManifest(jobId)).state, state)
    for (const [hash, kind] of artifacts) {
      assert.equal(await store.readArtifact(jobId, hash, kind), null)
    }
  }
})

test('cancelling waits for an in-flight artifact write and leaves no sensitive artifact', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const manifest = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const candidateHash = 'b'.repeat(64)
  const completionOrder = []
  await store.writeManifest(manifest)

  const artifactWrite = store
    .writeArtifact(manifest.jobId, candidateHash, new Uint8Array(32 * 1024 * 1024), 'candidate.pdf')
    .then(() => completionOrder.push('artifact'))
  const cancellation = store
    .writeManifest({ ...manifest, state: 'cancelled' })
    .then(() => completionOrder.push('cancel'))

  await Promise.all([artifactWrite, cancellation])

  assert.deepEqual(completionOrder, ['artifact', 'cancel'])
  assert.equal((await store.readManifest(manifest.jobId)).state, 'cancelled')
  assert.equal(await store.readArtifact(manifest.jobId, candidateHash, 'candidate.pdf'), null)
})

test('recording an export hash removes the remaining lightweight manifest', async () => {
  const root = await temporaryRoot()
  const manifest = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const { ready } = await writeReady(store, manifest)
  const applied = {
    ...ready,
    state: 'applied',
    pages: ready.pages.map((page) => ({ ...page, state: 'accepted' }))
  }
  await store.writeManifest(applied)

  await assert.rejects(store.writeManifest(applied), /terminal translation job cannot be changed/)
  await store.writeManifest({ ...applied, exportHash: 'e'.repeat(64) })

  assert.equal(await store.readManifest(manifest.jobId), null)
})

test('the store rejects traversal-shaped identifiers and unsupported artifacts', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const manifest = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  await store.writeManifest(manifest)

  await assert.rejects(
    store.readManifest('../../outside-job'),
    /invalid translation job identifier/
  )
  await assert.rejects(
    store.writeArtifact(manifest.jobId, '../candidate', new Uint8Array([1]), 'candidate.pdf'),
    /invalid translation artifact hash/
  )
  await assert.rejects(
    store.writeArtifact(manifest.jobId, 'b'.repeat(64), new Uint8Array([1]), 'qa.png'),
    /invalid translation artifact kind/
  )
  await assert.rejects(
    store.writeManifest({ ...manifest, jobId: '../../outside-job' }),
    /invalid translation job identifier/
  )
  await assert.rejects(
    store.writeManifest({ ...manifest, sourceHash: 'not-a-sha256' }),
    /invalid translation job manifest/
  )
  await assert.rejects(
    store.writeManifest({ ...manifest, state: 'applied', exportHash: '../export' }),
    /invalid translation job manifest/
  )
})

test('writes use private permissions, leave no temp files, and delete is idempotent', async () => {
  const root = await temporaryRoot()
  const manifest = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  await store.writeManifest(manifest)
  await store.writeArtifact(manifest.jobId, 'b'.repeat(64), new Uint8Array([1]), 'response.json')

  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(root)).mode & 0o777, 0o700)
    assert.equal(
      (await fs.stat(path.join(root, manifest.jobId, 'manifest.json'))).mode & 0o777,
      0o600
    )
    assert.equal(
      (await fs.stat(path.join(root, manifest.jobId, `${'b'.repeat(64)}.response.json`))).mode &
        0o777,
      0o600
    )
  }
  assert.equal(
    (await fs.readdir(path.join(root, manifest.jobId))).some((name) => name.endsWith('.tmp')),
    false
  )

  await store.delete(manifest.jobId)
  await store.delete(manifest.jobId)
  assert.equal(await store.readManifest(manifest.jobId), null)
})

test('a preflight manifest may bind source hashes and page indexes exactly once', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const manifest = makeManifest({
    jobId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds: ['page-1', 'page-2'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  await store.writeManifest(manifest)
  const bound = {
    ...manifest,
    state: 'running',
    pages: [
      { ...manifest.pages[0], sourceHash: 'b'.repeat(64), sourcePageIndex: 0 },
      { ...manifest.pages[1], sourceHash: 'b'.repeat(64), sourcePageIndex: 1 }
    ]
  }

  await store.writeManifest(bound)
  assert.deepEqual((await store.readManifest(manifest.jobId)).pages, bound.pages)

  await assert.rejects(
    store.writeManifest({
      ...bound,
      pages: [bound.pages[0], { ...bound.pages[1], sourcePageIndex: 0 }]
    }),
    /immutable translation page identity/
  )
  await assert.rejects(
    store.writeManifest({
      ...bound,
      pages: [{ ...bound.pages[0], sourceHash: 'c'.repeat(64) }, bound.pages[1]]
    }),
    /immutable translation page identity/
  )
})

test('source identity binding rejects reordered pages, mixed binding, and invalid page indexes', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const manifest = makeManifest({
    jobId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds: ['page-1', 'page-2'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  await store.writeManifest(manifest)

  for (const pages of [
    [
      { ...manifest.pages[1], sourceHash: 'b'.repeat(64), sourcePageIndex: 1 },
      { ...manifest.pages[0], sourceHash: 'b'.repeat(64), sourcePageIndex: 0 }
    ],
    [{ ...manifest.pages[0], sourceHash: 'b'.repeat(64), sourcePageIndex: 0 }, manifest.pages[1]],
    [
      { ...manifest.pages[0], sourceHash: 'b'.repeat(64), sourcePageIndex: -1 },
      { ...manifest.pages[1], sourceHash: 'b'.repeat(64), sourcePageIndex: 1 }
    ],
    [
      { ...manifest.pages[0], sourceHash: 'b'.repeat(64), sourcePageIndex: 0.5 },
      { ...manifest.pages[1], sourceHash: 'b'.repeat(64), sourcePageIndex: 1 }
    ]
  ]) {
    await assert.rejects(
      store.writeManifest({ ...manifest, state: 'running', pages }),
      /manifest|identity|index/
    )
  }
})

test('ready to applied rejects non-accepted pages without deleting staged artifacts', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const preflight = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const running = boundRunning(preflight)
  const { ready } = await writeReady(store, preflight)
  await store.writeArtifact(
    ready.jobId,
    ready.pages[0].candidateHash,
    new Uint8Array([1, 2, 3]),
    'candidate.pdf'
  )

  await assert.rejects(
    store.writeManifest({ ...ready, state: 'applied' }),
    /accepted|coherent|transition/
  )

  assert.deepEqual(
    await store.readArtifact(ready.jobId, ready.pages[0].candidateHash, 'candidate.pdf'),
    new Uint8Array([1, 2, 3])
  )
})

test('the store rejects ready to running regression and incoherent ready manifests', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const preflight = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const running = boundRunning(preflight)
  const { ready } = await writeReady(store, preflight)

  await assert.rejects(store.writeManifest(running), /regression|transition/)

  const other = manifestAt('11111111-2222-4333-8444-555555555555')
  await assert.rejects(
    store.writeManifest({ ...other, state: 'ready' }),
    /coherent|candidate-ready|structure/
  )
})

test('the store enforces page transitions and accepts the complete happy-path FSM', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const preflight = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const running = boundRunning(preflight)
  await store.writeManifest(preflight)

  await assert.rejects(
    store.writeManifest({
      ...running,
      pages: running.pages.map((page) => ({
        ...page,
        requestHash: 'c'.repeat(64),
        responseHash: 'd'.repeat(64),
        candidateHash: 'e'.repeat(64),
        state: 'candidate-ready'
      }))
    }),
    /page transition/
  )

  await store.writeManifest(running)
  const translated = {
    ...running,
    pages: running.pages.map((page) => ({
      ...page,
      requestHash: 'c'.repeat(64),
      responseHash: 'd'.repeat(64),
      state: 'translated'
    }))
  }
  await store.writeManifest(translated)
  const candidateReady = readyManifest(running)
  await store.writeManifest({ ...candidateReady, state: 'running' })
  await store.writeManifest(candidateReady)
  await store.writeManifest({
    ...candidateReady,
    state: 'applied',
    pages: candidateReady.pages.map((page) => ({ ...page, state: 'accepted' }))
  })

  assert.equal((await store.readManifest(preflight.jobId)).state, 'applied')
})

test('a failed job may retry through running but cannot jump directly to ready', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const preflight = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const running = boundRunning(preflight)
  const failed = {
    ...running,
    state: 'failed',
    pages: running.pages.map((page) => ({
      ...page,
      state: 'failed',
      issues: [
        {
          code: 'provider-failure',
          severity: 'blocking',
          pageId: page.pageId,
          message: 'retry'
        }
      ]
    }))
  }
  await store.writeManifest(preflight)
  await store.writeManifest(running)
  await store.writeManifest(failed)

  await assert.rejects(store.writeManifest(readyManifest(running)), /transition/)
  await store.writeManifest(running)
  assert.equal((await store.readManifest(preflight.jobId)).state, 'running')
})

test('the store accepts a retryable local staging failure without calling it a provider failure', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const preflight = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const running = boundRunning(preflight)
  const failed = {
    ...running,
    state: 'failed',
    pages: running.pages.map((page) => ({
      ...page,
      state: 'failed',
      issues: [
        {
          code: 'local-staging-failure',
          severity: 'blocking',
          pageId: page.pageId,
          message: 'Local translation response cache read failed: cache unavailable'
        }
      ]
    }))
  }

  await store.writeManifest(preflight)
  await store.writeManifest(running)
  await store.writeManifest(failed)

  assert.equal((await store.readManifest(preflight.jobId)).state, 'failed')
  assert.equal(
    (await store.readManifest(preflight.jobId)).pages[0].issues[0].code,
    'local-staging-failure'
  )
})

test('the store accepts invalidated candidate rebuild only through failed and running', async () => {
  const root = await temporaryRoot()
  const store = createTranslationJobStore(root, () => new Date('2026-07-30T09:05:00Z'))
  const preflight = manifestAt('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  const running = boundRunning(preflight)
  const { ready } = await writeReady(store, preflight)
  const invalidated = {
    ...ready,
    state: 'failed',
    guarantees: { ...ready.guarantees, pdfStructure: 'not-checked' },
    pages: ready.pages.map((page) => ({
      ...page,
      candidateHash: undefined,
      state: 'failed',
      issues: [
        {
          code: 'modified-after-check',
          severity: 'blocking',
          pageId: page.pageId,
          message: 'changed after QA'
        }
      ]
    }))
  }
  await store.writeManifest(invalidated)
  const retrying = { ...invalidated, state: 'running' }
  await store.writeManifest(retrying)
  const translated = {
    ...retrying,
    pages: retrying.pages.map((page) => ({ ...page, state: 'translated' }))
  }
  await store.writeManifest(translated)
  const rebuilt = readyManifest(running)
  await store.writeManifest({ ...rebuilt, state: 'running' })
  await store.writeManifest(rebuilt)

  assert.equal((await store.readManifest(preflight.jobId)).state, 'ready')
})
