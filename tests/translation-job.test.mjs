import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, test } from 'node:test'
import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas'
import { PDFDocument } from 'pdf-lib'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'

let server
let applyPageSourceBatchAtomically
let applyPreparedTranslationJob
let cancelTranslationJob
let canonicalizeJson
let createPageMutationChannel
let invalidateTranslationManifestForPages
let loadSource
let makeManifest
let replacePageSourcesAtomically
let runTranslationJob
let sha256
let TranslationResponseCacheError
let validatePageCandidate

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
    cancelTranslationJob,
    createPageMutationChannel,
    invalidateTranslationManifestForPages,
    runTranslationJob
  } = await server.ssrLoadModule('/src/renderer/src/translation/job.ts'))
  ;({ applyPageSourceBatchAtomically, replacePageSourcesAtomically } = await server.ssrLoadModule(
    '/src/renderer/src/app/useCollection.ts'
  ))
  ;({ canonicalizeJson, sha256 } = await server.ssrLoadModule(
    '/src/renderer/src/translation/hash.ts'
  ))
  ;({ TranslationResponseCacheError } = await server.ssrLoadModule(
    '/src/renderer/src/translation/provider.ts'
  ))
  ;({ makeManifest } = await server.ssrLoadModule('/src/renderer/src/translation/types.ts'))
  ;({ validatePageCandidate } = await server.ssrLoadModule(
    '/src/renderer/src/translation/candidate.ts'
  ))
  ;({ loadSource } = await server.ssrLoadModule('/src/renderer/src/pdfx/source.ts'))
})

after(async () => {
  await server?.close()
  globalThis.document = originalDocument
  globalThis.DOMMatrix = originalDOMMatrix
  globalThis.fetch = originalFetch
  globalThis.ImageData = originalImageData
  globalThis.Path2D = originalPath2D
})

const clone = (value) => structuredClone(value)

async function blankCandidate(pageId) {
  const pdf = await PDFDocument.create()
  pdf.setTitle(pageId)
  pdf.addPage([200, 100])
  const bytes = Uint8Array.from(await pdf.save())
  const loaded = await loadSource(bytes)
  const entry = {
    id: pageId,
    source: loaded.source,
    pageIndex: 0,
    width: 200,
    height: 100
  }
  try {
    return await validatePageCandidate({
      pageId,
      entry,
      segments: [],
      response: {
        requestHash: await sha256(`request:${pageId}`),
        responseHash: await sha256(canonicalizeJson({ replacements: [] })),
        replacements: []
      },
      candidateBytes: bytes,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })
  } finally {
    await loaded.source.pdf.destroy()
  }
}

async function blockingCandidate(pageId) {
  const pdf = await PDFDocument.create()
  pdf.addPage([200, 100])
  const sourceBytes = Uint8Array.from(await pdf.save())
  const loaded = await loadSource(sourceBytes)
  const entry = {
    id: pageId,
    source: loaded.source,
    pageIndex: 0,
    width: 200,
    height: 100
  }
  try {
    return await validatePageCandidate({
      pageId,
      entry,
      segments: [],
      response: {
        requestHash: await sha256(`request:${pageId}`),
        responseHash: await sha256(canonicalizeJson({ replacements: [] })),
        replacements: []
      },
      candidateBytes: new Uint8Array([1, 2, 3]),
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })
  } finally {
    await loaded.source.pdf.destroy()
  }
}

async function translatedResponse(pageId, replacements = []) {
  const canonical = canonicalizeJson({ replacements })
  return {
    requestHash: await sha256(`request:${pageId}`),
    responseHash: await sha256(canonical),
    replacements
  }
}

async function harness(pageIds = ['page-1', 'page-2', 'page-3']) {
  const manifest = makeManifest({
    jobId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds,
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  const artifacts = new Map()
  const candidates = new Map()
  const current = new Map()
  const sourceBytes = new Map()
  const translated = []
  const built = []
  const persisted = []
  const changed = []
  const applied = []
  const expectedBatches = []

  for (const [index, pageId] of pageIds.entries()) {
    const bytes = new Uint8Array([37, 80, 68, 70, index + 1, 10])
    sourceBytes.set(pageId, bytes)
    current.set(pageId, {
      bytes: Uint8Array.from(bytes),
      pageIndex: index,
      revision: `source:${pageId}`
    })
    candidates.set(pageId, await blankCandidate(pageId))
  }

  const deps = {
    async translatePage(pageId, signal) {
      signal.throwIfAborted()
      translated.push(pageId)
      return translatedResponse(pageId)
    },
    async buildCandidate(pageId) {
      built.push(pageId)
      return candidates.get(pageId)
    },
    async persist(value) {
      persisted.push(clone(value))
    },
    async applyBatch(batch, expectedSources) {
      expectedBatches.push(clone(expectedSources))
      assert.deepEqual(
        expectedSources,
        batch.map(({ pageId }) => {
          const value = current.get(pageId)
          return {
            pageId,
            expectedRevision: value.revision,
            expectedPageIndex: value.pageIndex
          }
        })
      )
      applied.push(batch.map(({ pageId, hash }) => ({ pageId, hash })))
      for (const candidate of batch) {
        current.set(candidate.pageId, {
          bytes: candidate.bytes,
          pageIndex: 0,
          revision: `candidate:${candidate.hash}`
        })
      }
    },
    async readCurrentPage(pageId) {
      const value = current.get(pageId)
      return value
        ? {
            bytes: Uint8Array.from(value.bytes),
            pageIndex: value.pageIndex,
            revision: value.revision
          }
        : null
    },
    artifacts: {
      async write(hash, kind, bytes) {
        artifacts.set(`${hash}.${kind}`, Uint8Array.from(bytes))
      },
      async read(hash, kind) {
        const bytes = artifacts.get(`${hash}.${kind}`)
        return bytes ? Uint8Array.from(bytes) : null
      }
    }
  }

  return {
    applied,
    artifacts,
    built,
    candidates,
    changed,
    current,
    deps,
    expectedBatches,
    manifest,
    persisted,
    sourceBytes,
    translated,
    onChange(value) {
      changed.push(clone(value))
    }
  }
}

test('page 3 provider failure leaves the visible collection unchanged and prepare never applies', async () => {
  const env = await harness()
  const incoming = clone(env.manifest)
  const visibleBefore = clone([...env.current])
  env.deps.translatePage = async (pageId, signal) => {
    signal.throwIfAborted()
    env.translated.push(pageId)
    if (pageId === 'page-3') throw new Error('provider unavailable')
    return translatedResponse(pageId)
  }

  const result = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(result.state, 'failed')
  assert.equal(result.pages[2].state, 'failed')
  assert.equal(result.pages[2].issues[0].code, 'provider-failure')
  assert.equal(result.guarantees.pdfStructure, 'pending')
  assert.equal(result.guarantees.layout, 'not-checked')
  assert.deepEqual(env.applied, [])
  assert.deepEqual([...env.current], visibleBefore)
  assert.deepEqual(env.manifest, incoming)
})

test('a fully prepared job becomes ready without applying or mutating its input', async () => {
  const env = await harness()
  const incoming = clone(env.manifest)

  const result = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(result.state, 'ready')
  assert.deepEqual(
    result.pages.map(({ state }) => state),
    ['candidate-ready', 'candidate-ready', 'candidate-ready']
  )
  assert.deepEqual(env.applied, [])
  assert.deepEqual(env.manifest, incoming)
})

test('first prepare persists every exact source identity before staging source PDFs', async () => {
  const env = await harness(['page-1', 'page-2'])
  const order = []
  const persist = env.deps.persist
  const write = env.deps.artifacts.write
  env.deps.persist = async (value) => {
    order.push(`persist:${value.state}`)
    return persist(value)
  }
  env.deps.artifacts.write = async (hash, kind, bytes) => {
    order.push(`write:${kind}`)
    return write(hash, kind, bytes)
  }

  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(order[0], 'persist:running')
  assert.equal(order[1], 'write:source.pdf')
  for (const page of ready.pages) {
    assert.match(page.sourceHash, /^[a-f0-9]{64}$/)
    assert.equal(Number.isInteger(page.sourcePageIndex), true)
    assert.deepEqual(
      env.artifacts.get(`${page.sourceHash}.source.pdf`),
      env.sourceBytes.get(page.pageId)
    )
  }
})

test('recovery skips valid staged candidates and calls the provider only for failed page 3', async () => {
  const env = await harness()
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  const retry = clone(ready)
  retry.state = 'failed'
  retry.pages[2] = {
    ...retry.pages[2],
    state: 'failed',
    requestHash: undefined,
    responseHash: undefined,
    candidateHash: undefined,
    issues: [
      {
        code: 'provider-failure',
        severity: 'blocking',
        pageId: 'page-3',
        message: 'retry'
      }
    ]
  }
  for (const [key] of env.artifacts) {
    if (key.endsWith('.response.json') && key.startsWith(ready.pages[2].responseHash)) {
      env.artifacts.delete(key)
    }
    if (key.endsWith('.candidate.pdf') && key.startsWith(ready.pages[2].candidateHash)) {
      env.artifacts.delete(key)
    }
  }
  env.translated.length = 0
  env.built.length = 0

  const resumed = await runTranslationJob(
    retry,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(resumed.state, 'ready')
  assert.deepEqual(env.translated, ['page-3'])
  assert.deepEqual(env.built, ['page-3'])
})

test('a translated response rebuilds a missing candidate without another provider call', async () => {
  const env = await harness(['page-1'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  env.artifacts.delete(`${ready.pages[0].candidateHash}.candidate.pdf`)
  const translatedManifest = clone(ready)
  translatedManifest.state = 'failed'
  translatedManifest.pages[0].state = 'translated'
  translatedManifest.pages[0].candidateHash = undefined
  env.translated.length = 0
  env.built.length = 0

  const resumed = await runTranslationJob(
    translatedManifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(resumed.state, 'ready')
  assert.deepEqual(env.translated, [])
  assert.deepEqual(env.built, ['page-1'])
})

test('a provider response whose hash does not attest canonical replacements fails closed', async () => {
  const env = await harness(['page-1'])
  env.deps.translatePage = async () => ({
    requestHash: 'b'.repeat(64),
    responseHash: 'c'.repeat(64),
    replacements: []
  })

  const result = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(result.state, 'failed')
  assert.equal(result.pages[0].issues[0].code, 'provider-failure')
  assert.equal(
    [...env.artifacts.keys()].some((key) => key.endsWith('.response.json')),
    false
  )
})

test('a local response-cache failure is blocking, honest, and retryable', async () => {
  const env = await harness(['page-1'])
  let attempts = 0
  env.deps.translatePage = async (pageId, signal) => {
    signal.throwIfAborted()
    attempts += 1
    if (attempts === 1) {
      throw new TranslationResponseCacheError('write', new Error('cache disk full'))
    }
    return translatedResponse(pageId)
  }

  const failed = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(failed.state, 'failed')
  assert.equal(failed.pages[0].state, 'failed')
  assert.deepEqual(failed.pages[0].issues, [
    {
      code: 'local-staging-failure',
      severity: 'blocking',
      pageId: 'page-1',
      message: 'Local translation response cache write failed: cache disk full'
    }
  ])
  assert.equal(/provider failed/i.test(failed.pages[0].issues[0].message), false)

  const retried = await runTranslationJob(
    failed,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(retried.state, 'ready')
  assert.equal(retried.pages[0].state, 'candidate-ready')
  assert.equal(
    retried.pages[0].issues.some(({ code }) => code === 'local-staging-failure'),
    false
  )
  assert.equal(attempts, 2)
})

test('response staging failure stays recoverable and is not misreported as provider failure', async () => {
  const env = await harness(['page-1'])
  const write = env.deps.artifacts.write
  env.deps.artifacts.write = async (hash, kind, bytes) => {
    if (kind === 'response.json') throw new Error('response disk full')
    return write(hash, kind, bytes)
  }

  await assert.rejects(
    runTranslationJob(env.manifest, env.deps, new AbortController().signal, env.onChange),
    /response disk full/
  )

  assert.equal(env.persisted.at(-1).state, 'running')
  assert.equal(
    env.persisted.at(-1).pages[0].issues.some(({ code }) => code === 'provider-failure'),
    false
  )
})

test('abort after response artifact write never persists translated', async () => {
  const env = await harness(['page-1'])
  const controller = new AbortController()
  let enteredWrite
  let releaseWrite
  const entered = new Promise((resolve) => {
    enteredWrite = resolve
  })
  const release = new Promise((resolve) => {
    releaseWrite = resolve
  })
  const write = env.deps.artifacts.write
  env.deps.artifacts.write = async (hash, kind, bytes) => {
    if (kind === 'response.json') {
      enteredWrite()
      await release
    }
    return write(hash, kind, bytes)
  }

  const running = runTranslationJob(env.manifest, env.deps, controller.signal, env.onChange)
  await entered
  controller.abort(new DOMException('stop', 'AbortError'))
  releaseWrite()

  await assert.rejects(running, (error) => error?.name === 'AbortError')
  assert.equal(
    env.persisted.some(({ pages }) => pages[0].state === 'translated'),
    false
  )
  assert.equal(
    [...env.artifacts.keys()].some((key) => key.endsWith('.response.json')),
    true
  )
})

test('an ineligible or hash-mismatched candidate fails QA and is never ready', async () => {
  const env = await harness(['page-1'])
  const genuine = env.candidates.get('page-1')
  env.deps.buildCandidate = async () => ({ ...genuine, hash: '0'.repeat(64) })

  const result = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(result.state, 'failed')
  assert.equal(result.pages[0].state, 'failed')
  assert.equal(
    result.pages[0].issues.some(({ severity }) => severity === 'blocking'),
    true
  )
  assert.deepEqual(env.applied, [])
})

test('a structurally blocked but content-addressed candidate is staged for honest recovery diagnostics', async () => {
  const env = await harness(['page-1'])
  const blocked = await blockingCandidate('page-1')
  env.deps.buildCandidate = async () => blocked

  const result = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(result.state, 'failed')
  assert.equal(result.pages[0].candidateHash, blocked.hash)
  assert.deepEqual(env.artifacts.get(`${blocked.hash}.candidate.pdf`), blocked.bytes)
  assert.equal(
    result.pages[0].issues.some(({ severity }) => severity === 'blocking'),
    true
  )
})

test('candidate staging failure leaves the translated response recoverable without a false QA failure', async () => {
  const env = await harness(['page-1'])
  const write = env.deps.artifacts.write
  env.deps.artifacts.write = async (hash, kind, bytes) => {
    if (kind === 'candidate.pdf') throw new Error('candidate disk full')
    return write(hash, kind, bytes)
  }

  await assert.rejects(
    runTranslationJob(env.manifest, env.deps, new AbortController().signal, env.onChange),
    /candidate disk full/
  )

  assert.equal(env.persisted.at(-1).state, 'running')
  assert.equal(env.persisted.at(-1).pages[0].state, 'translated')
  assert.deepEqual(env.persisted.at(-1).pages[0].issues, [])
})

test('abort after candidate artifact write never persists candidate-ready', async () => {
  const env = await harness(['page-1'])
  const controller = new AbortController()
  let enteredWrite
  let releaseWrite
  const entered = new Promise((resolve) => {
    enteredWrite = resolve
  })
  const release = new Promise((resolve) => {
    releaseWrite = resolve
  })
  const write = env.deps.artifacts.write
  env.deps.artifacts.write = async (hash, kind, bytes) => {
    if (kind === 'candidate.pdf') {
      enteredWrite()
      await release
    }
    return write(hash, kind, bytes)
  }

  const running = runTranslationJob(env.manifest, env.deps, controller.signal, env.onChange)
  await entered
  controller.abort(new DOMException('stop', 'AbortError'))
  releaseWrite()

  await assert.rejects(running, (error) => error?.name === 'AbortError')
  assert.equal(
    env.persisted.some(({ pages }) => pages[0].state === 'candidate-ready'),
    false
  )
  assert.equal(
    [...env.artifacts.keys()].some((key) => key.endsWith('.candidate.pdf')),
    true
  )
})

test('a corrupt staged candidate is rebuilt from the staged response', async () => {
  const env = await harness(['page-1'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  env.artifacts.set(`${ready.pages[0].candidateHash}.candidate.pdf`, new Uint8Array([1, 2, 3]))
  env.translated.length = 0
  env.built.length = 0

  const resumed = await runTranslationJob(
    ready,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(resumed.state, 'ready')
  assert.deepEqual(env.translated, [])
  assert.deepEqual(env.built, ['page-1'])
})

test('apply reloads and hashes every candidate then applies the complete batch once', async () => {
  const env = await harness()
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  env.applied.length = 0
  env.changed.length = 0

  const applied = await applyPreparedTranslationJob(
    ready,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(applied.state, 'applied')
  assert.equal(env.applied.length, 1)
  assert.deepEqual(
    env.applied[0].map(({ pageId }) => pageId),
    ['page-1', 'page-2', 'page-3']
  )
  assert.equal(env.changed.length, 1)
  assert.equal(env.changed[0].state, 'applied')
})

test('apply rejects a corrupt candidate, stale source, mixed state, and wrong source page index', async () => {
  for (const scenario of ['corrupt', 'stale', 'mixed', 'wrong-index']) {
    const env = await harness(['page-1', 'page-2'])
    const ready = await runTranslationJob(
      env.manifest,
      env.deps,
      new AbortController().signal,
      env.onChange
    )
    env.applied.length = 0
    if (scenario === 'corrupt') {
      env.artifacts.set(`${ready.pages[0].candidateHash}.candidate.pdf`, new Uint8Array([1, 2, 3]))
    } else if (scenario === 'stale') {
      env.current.set('page-1', {
        bytes: new Uint8Array([9, 9]),
        pageIndex: 0,
        revision: 'stale:page-1'
      })
    } else if (scenario === 'mixed') {
      const candidate = env.candidates.get('page-1')
      env.current.set('page-1', {
        bytes: candidate.bytes,
        pageIndex: 0,
        revision: `candidate:${candidate.hash}`
      })
    } else {
      const original = env.current.get('page-1')
      env.current.set('page-1', {
        bytes: original.bytes,
        pageIndex: original.pageIndex + 1,
        revision: 'source:page-1'
      })
    }

    await assert.rejects(
      applyPreparedTranslationJob(ready, env.deps, new AbortController().signal, env.onChange),
      /candidate|source|mixed|stale|identity/i,
      scenario
    )
    assert.deepEqual(env.applied, [], scenario)
  }
})

test('retry after apply-visible persist failure finalizes without a second apply', async () => {
  const env = await harness(['page-1', 'page-2'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  let failAppliedPersist = true
  const persist = env.deps.persist
  env.deps.persist = async (value) => {
    if (value.state === 'applied' && failAppliedPersist) {
      failAppliedPersist = false
      throw new Error('disk full')
    }
    return persist(value)
  }
  env.applied.length = 0
  env.changed.length = 0

  await assert.rejects(
    applyPreparedTranslationJob(ready, env.deps, new AbortController().signal, env.onChange),
    /disk full/
  )
  assert.equal(env.applied.length, 1)
  assert.equal(env.changed.length, 0)

  const recovered = await applyPreparedTranslationJob(
    ready,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  assert.equal(recovered.state, 'applied')
  assert.equal(env.applied.length, 1)
  assert.equal(env.changed.length, 1)
})

test('ready manifest with deleted artifacts finalizes from current candidates without apply', async () => {
  const env = await harness(['page-1', 'page-2'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  for (const page of ready.pages) {
    const candidate = env.candidates.get(page.pageId)
    env.current.set(page.pageId, {
      bytes: candidate.bytes,
      pageIndex: 0,
      revision: `candidate:${candidate.hash}`
    })
  }
  env.artifacts.clear()
  env.persisted.length = 0
  env.changed.length = 0
  env.applied.length = 0

  const recovered = await applyPreparedTranslationJob(
    ready,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(recovered.state, 'applied')
  assert.equal(env.persisted.length, 1)
  assert.equal(env.persisted[0].state, 'applied')
  assert.equal(env.applied.length, 0)
  assert.equal(env.changed.length, 1)
})

test('persist retry stays idempotent when one accepted candidate is byte-identical to its source', async () => {
  const env = await harness(['page-1', 'page-2'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  const noOpCandidate = env.candidates.get('page-1')
  ready.pages[0].sourceHash = noOpCandidate.hash
  ready.pages[0].sourcePageIndex = 0
  env.current.set('page-1', {
    bytes: noOpCandidate.bytes,
    pageIndex: 0,
    revision: 'source:page-1'
  })
  let failAppliedPersist = true
  const persist = env.deps.persist
  env.deps.persist = async (value) => {
    if (value.state === 'applied' && failAppliedPersist) {
      failAppliedPersist = false
      throw new Error('disk full')
    }
    return persist(value)
  }
  env.applied.length = 0

  await assert.rejects(
    applyPreparedTranslationJob(ready, env.deps, new AbortController().signal, env.onChange),
    /disk full/
  )
  assert.equal(env.applied.length, 1)

  const recovered = await applyPreparedTranslationJob(
    ready,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  assert.equal(recovered.state, 'applied')
  assert.equal(env.applied.length, 1)
})

test('cancel writes terminal state, notifies once, and never applies', async () => {
  const env = await harness(['page-1'])

  const cancelled = await cancelTranslationJob(env.manifest, env.deps, env.onChange)

  assert.equal(cancelled.state, 'cancelled')
  assert.equal(env.persisted.at(-1).state, 'cancelled')
  assert.equal(env.changed.at(-1).state, 'cancelled')
  assert.deepEqual(env.applied, [])
})

test('abort propagates without terminalizing or deleting recoverable work', async () => {
  const env = await harness(['page-1'])
  const controller = new AbortController()
  controller.abort(new DOMException('stop', 'AbortError'))

  await assert.rejects(
    runTranslationJob(env.manifest, env.deps, controller.signal, env.onChange),
    (error) => error?.name === 'AbortError'
  )
  assert.equal(
    env.persisted.some(({ state }) => state === 'cancelled'),
    false
  )
  assert.equal(
    env.persisted.some(({ state }) => state === 'failed'),
    false
  )
})

test('an abort during provider work leaves the persisted job running and recoverable', async () => {
  const env = await harness(['page-1'])
  const controller = new AbortController()
  env.deps.translatePage = async () => {
    const error = new DOMException('stop', 'AbortError')
    controller.abort(error)
    throw error
  }

  await assert.rejects(
    runTranslationJob(env.manifest, env.deps, controller.signal, env.onChange),
    (error) => error?.name === 'AbortError'
  )

  assert.equal(env.persisted.at(-1).state, 'running')
  assert.equal(
    env.persisted.some(({ state }) => state === 'failed'),
    false
  )
  assert.equal(
    env.persisted.some(({ state }) => state === 'cancelled'),
    false
  )
  assert.equal(
    [...env.artifacts.keys()].some((key) => key.endsWith('.source.pdf')),
    true
  )
})

test('the same source PDF hash with a different page index is not the same frozen page', async () => {
  const env = await harness(['page-1', 'page-2'])
  const shared = new Uint8Array([37, 80, 68, 70, 7])
  env.current.set('page-1', { bytes: shared, pageIndex: 0, revision: 'source:page-1' })
  env.current.set('page-2', { bytes: shared, pageIndex: 1, revision: 'source:page-2' })
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  env.current.set('page-2', { bytes: shared, pageIndex: 0, revision: 'source:page-2' })

  await assert.rejects(
    applyPreparedTranslationJob(ready, env.deps, new AbortController().signal, env.onChange),
    /source|identity|stale/i
  )
  assert.deepEqual(env.applied, [])
})

test('apply passes runtime revisions and a CAS rejection leaves the collection untouched', async () => {
  const env = await harness(['page-1', 'page-2'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  const currentBefore = clone([...env.current])
  env.applied.length = 0
  env.deps.applyBatch = async (_batch, expectedSources) => {
    env.current.get('page-1').revision = 'external:page-1'
    const changed = expectedSources.some(({ pageId, expectedRevision, expectedPageIndex }) => {
      const current = env.current.get(pageId)
      return current.revision !== expectedRevision || current.pageIndex !== expectedPageIndex
    })
    if (changed) throw new Error('page source compare-and-swap failed')
    assert.fail('CAS must reject changed revision')
  }

  await assert.rejects(
    applyPreparedTranslationJob(ready, env.deps, new AbortController().signal, env.onChange),
    /compare-and-swap/
  )

  assert.deepEqual(env.applied, [])
  assert.deepEqual(
    [...env.current].map(([pageId, value]) => [pageId, value.bytes, value.pageIndex]),
    currentBefore.map(([pageId, value]) => [pageId, value.bytes, value.pageIndex])
  )
})

function fakeSource(id, byte) {
  return { id, bytes: new Uint8Array([byte]), pdf: {} }
}

function docsFixture() {
  return [
    {
      id: 'doc-1',
      name: 'One',
      pages: [
        { id: 'page-1', source: fakeSource('source-1', 1), pageIndex: 0, width: 10, height: 10 },
        { id: 'page-2', source: fakeSource('source-2', 2), pageIndex: 1, width: 10, height: 10 }
      ]
    }
  ]
}

test('batch replacement validates first, uses one state update and one undo entry, then undo/redo all', () => {
  let docs = docsFixture()
  const undoEntries = []
  let stateUpdates = 0
  const channel = createPageMutationChannel()
  const events = []
  channel.subscribe((event) => events.push(event))
  const replacements = [
    { pageId: 'page-1', source: fakeSource('candidate-1', 7), pageIndex: 0 },
    { pageId: 'page-2', source: fakeSource('candidate-2', 8), pageIndex: 0 }
  ]

  replacePageSourcesAtomically(
    docs,
    replacements,
    (entry) => undoEntries.push(entry),
    (next) => {
      stateUpdates += 1
      docs = next
    },
    channel
  )

  assert.equal(stateUpdates, 1)
  assert.equal(undoEntries.length, 1)
  assert.deepEqual(
    docs[0].pages.map(({ source }) => source.id),
    ['candidate-1', 'candidate-2']
  )
  assert.deepEqual(events[0].pageIds, ['page-1', 'page-2'])

  applyPageSourceBatchAtomically(
    docs,
    undoEntries[0],
    'undo',
    (next) => {
      stateUpdates += 1
      docs = next
    },
    channel
  )
  assert.deepEqual(
    docs[0].pages.map(({ source }) => source.id),
    ['source-1', 'source-2']
  )

  applyPageSourceBatchAtomically(
    docs,
    undoEntries[0],
    'redo',
    (next) => {
      stateUpdates += 1
      docs = next
    },
    channel
  )
  assert.deepEqual(
    docs[0].pages.map(({ source }) => source.id),
    ['candidate-1', 'candidate-2']
  )
  assert.equal(stateUpdates, 3)

  const beforeInvalid = docs
  assert.throws(
    () =>
      replacePageSourcesAtomically(
        docs,
        [replacements[0], { pageId: 'missing', source: fakeSource('bad', 9), pageIndex: 0 }],
        () => assert.fail('must validate before undo'),
        () => assert.fail('must validate before state'),
        channel
      ),
    /missing/
  )
  assert.strictEqual(docs, beforeInvalid)
})

test('translation apply can explicitly suppress mutation events but its later undo cannot', () => {
  let docs = docsFixture()
  const entries = []
  const events = []
  const channel = createPageMutationChannel()
  channel.subscribe((event) => events.push(event))

  replacePageSourcesAtomically(
    docs,
    [{ pageId: 'page-1', source: fakeSource('candidate', 7), pageIndex: 0 }],
    (entry) => entries.push(entry),
    (next) => {
      docs = next
    },
    channel,
    { emitMutation: false }
  )
  assert.deepEqual(events, [])

  applyPageSourceBatchAtomically(
    docs,
    entries[0],
    'undo',
    (next) => {
      docs = next
    },
    channel
  )
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].pageIds, ['page-1'])
})

test('batch source CAS validates revisions before undo or state mutation', () => {
  let docs = docsFixture()
  const sourceSnapshot = docs[0].pages.map((page) => ({
    pageId: page.id,
    expectedRevision: page.source.id,
    expectedPageIndex: page.pageIndex
  }))
  const replacements = [
    { pageId: 'page-1', source: fakeSource('candidate-1', 7), pageIndex: 0 },
    { pageId: 'page-2', source: fakeSource('candidate-2', 8), pageIndex: 0 }
  ]
  docs = [
    {
      ...docs[0],
      pages: docs[0].pages.map((page) =>
        page.id === 'page-1' ? { ...page, source: fakeSource('external-revision', 9) } : page
      )
    }
  ]
  let undoCount = 0
  let stateCount = 0

  assert.throws(
    () =>
      replacePageSourcesAtomically(
        docs,
        replacements,
        () => {
          undoCount += 1
        },
        () => {
          stateCount += 1
        },
        undefined,
        { expectedSources: sourceSnapshot }
      ),
    /compare-and-swap/
  )
  assert.equal(undoCount, 0)
  assert.equal(stateCount, 0)
  assert.equal(docs[0].pages[0].source.id, 'external-revision')
})

test('chat, manual, form, undo, and redo invalidation is irreversible and deduplicated', () => {
  const manifest = makeManifest({
    jobId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds: ['page-1', 'page-2'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  manifest.state = 'ready'
  manifest.guarantees.pdfStructure = 'passed'
  manifest.pages[0].state = 'candidate-ready'
  manifest.pages[0].candidateHash = 'b'.repeat(64)
  const channel = createPageMutationChannel()
  let current = manifest
  const unsubscribe = channel.subscribe(({ pageIds }) => {
    current = invalidateTranslationManifestForPages(current, pageIds)
  })

  for (const origin of ['chat', 'manual', 'form', 'undo', 'redo']) {
    channel.emit({ pageIds: ['page-1', 'page-2'], origin })
  }

  assert.equal(current.guarantees.pdfStructure, 'not-checked')
  assert.equal(
    current.pages[0].issues.filter(({ code }) => code === 'modified-after-check').length,
    1
  )
  assert.equal(current.pages[0].state, 'failed')
  assert.equal(current.pages[0].candidateHash, undefined)
  assert.deepEqual(current.pages[1].issues, [])
  unsubscribe()
  const snapshot = current
  channel.emit({ pageIds: ['page-1'], origin: 'manual' })
  assert.strictEqual(current, snapshot)
})

test('modified-after-check is blocking and prevents apply until QA is rerun', async () => {
  const env = await harness(['page-1'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  const invalidated = invalidateTranslationManifestForPages(ready, ['page-1'])

  assert.equal(invalidated.state, 'failed')
  assert.equal(invalidated.guarantees.pdfStructure, 'not-checked')
  assert.equal(invalidated.pages[0].state, 'failed')
  assert.equal(invalidated.pages[0].candidateHash, undefined)
  assert.equal(
    invalidated.pages[0].issues.find(({ code }) => code === 'modified-after-check').severity,
    'blocking'
  )
  await assert.rejects(
    applyPreparedTranslationJob(invalidated, env.deps, new AbortController().signal, env.onChange),
    /not ready|structural|modified/i
  )
  assert.deepEqual(env.applied, [])
})

test('an invalidated ready job rebuilds QA from its cached response before becoming ready', async () => {
  const env = await harness(['page-1'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  const invalidated = invalidateTranslationManifestForPages(ready, ['page-1'])
  env.translated.length = 0
  env.built.length = 0
  env.persisted.length = 0

  const resumed = await runTranslationJob(
    invalidated,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(resumed.state, 'ready')
  assert.equal(resumed.pages[0].state, 'candidate-ready')
  assert.match(resumed.pages[0].candidateHash, /^[a-f0-9]{64}$/)
  assert.deepEqual(env.translated, [])
  assert.deepEqual(env.built, ['page-1'])
  const translated = env.persisted.find(({ pages }) => pages[0].state === 'translated')
  const candidateReady = env.persisted.find(({ pages }) => pages[0].state === 'candidate-ready')
  assert.equal(
    translated.pages[0].issues.some(({ code }) => code === 'modified-after-check'),
    true
  )
  assert.equal(
    candidateReady.pages[0].issues.some(({ code }) => code === 'modified-after-check'),
    false
  )
})

test('blocked rebuilt QA keeps the invalidation honest and the job failed', async () => {
  const env = await harness(['page-1'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  const invalidated = invalidateTranslationManifestForPages(ready, ['page-1'])
  env.candidates.set('page-1', await blockingCandidate('page-1'))
  env.built.length = 0

  const resumed = await runTranslationJob(
    invalidated,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(resumed.state, 'failed')
  assert.equal(resumed.pages[0].state, 'failed')
  assert.deepEqual(env.built, ['page-1'])
  assert.equal(
    resumed.pages[0].issues.some(({ code }) => code === 'modified-after-check'),
    true
  )
  assert.equal(
    resumed.pages[0].issues.some(({ severity }) => severity === 'blocking'),
    true
  )
})

test('an invalidated job refuses a changed durable source instead of rebinding it', async () => {
  const env = await harness(['page-1'])
  const ready = await runTranslationJob(
    env.manifest,
    env.deps,
    new AbortController().signal,
    env.onChange
  )
  const invalidated = invalidateTranslationManifestForPages(ready, ['page-1'])
  const frozenSourceHash = invalidated.pages[0].sourceHash
  const frozenSourcePageIndex = invalidated.pages[0].sourcePageIndex
  env.current.set('page-1', {
    bytes: new Uint8Array([37, 80, 68, 70, 99, 10]),
    pageIndex: frozenSourcePageIndex,
    revision: 'external-revision'
  })
  env.translated.length = 0
  env.built.length = 0

  const resumed = await runTranslationJob(
    invalidated,
    env.deps,
    new AbortController().signal,
    env.onChange
  )

  assert.equal(resumed.state, 'failed')
  assert.equal(resumed.pages[0].sourceHash, frozenSourceHash)
  assert.equal(resumed.pages[0].sourcePageIndex, frozenSourcePageIndex)
  assert.equal(
    resumed.pages[0].issues.some(({ code }) => code === 'page-geometry'),
    true
  )
  assert.deepEqual(env.translated, [])
  assert.deepEqual(env.built, [])
})

test('each mutation listener receives its own frozen event snapshot', () => {
  const channel = createPageMutationChannel()
  let firstEvent
  let secondEvent
  channel.subscribe((event) => {
    firstEvent = event
    assert.equal(Object.isFrozen(event), true)
    assert.equal(Object.isFrozen(event.pageIds), true)
    assert.throws(() => event.pageIds.push('page-2'), TypeError)
  })
  channel.subscribe((event) => {
    secondEvent = event
  })

  channel.emit({ pageIds: ['page-1'], origin: 'manual' })

  assert.notStrictEqual(firstEvent, secondEvent)
  assert.notStrictEqual(firstEvent.pageIds, secondEvent.pageIds)
  assert.deepEqual(secondEvent, { pageIds: ['page-1'], origin: 'manual' })
})
