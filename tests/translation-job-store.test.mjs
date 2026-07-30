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
    await store.writeManifest(manifest)
    for (const [hash, kind] of artifacts) {
      await store.writeArtifact(jobId, hash, new Uint8Array([index + 1]), kind)
    }

    await store.writeManifest({ ...manifest, state })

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
  await store.writeManifest({ ...manifest, state: 'applied' })

  await assert.rejects(
    store.writeManifest({ ...manifest, state: 'applied' }),
    /terminal translation job cannot be changed/
  )
  await store.writeManifest({ ...manifest, state: 'applied', exportHash: 'e'.repeat(64) })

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
