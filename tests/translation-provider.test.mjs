import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, test } from 'node:test'
import { APICallError } from 'ai'
import { createServer } from 'vite'

let server
let createPageTranslator
let RetryPolicyError
let TranslationResponseCacheError
let TranslationResponseValidationError
let UnsupportedTranslationPageError

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({
    createPageTranslator,
    TranslationResponseCacheError,
    TranslationResponseValidationError,
    UnsupportedTranslationPageError
  } = await server.ssrLoadModule('/src/renderer/src/translation/provider.ts'))
  ;({ RetryPolicyError } = await server.ssrLoadModule('/src/renderer/src/translation/retry.ts'))
})

after(async () => {
  await server?.close()
})

function segment(text, index) {
  return {
    family: 'sans',
    bold: false,
    italic: false,
    condensed: false,
    fontName: 'DejaVu Sans',
    index,
    line: index,
    block: 0,
    text,
    rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.1 },
    fontSize: 12,
    widthPts: 120,
    baselineX: 0.1,
    baselineY: 0.18
  }
}

function plan(segments = [segment('Dose RX-7 at 0.03%.', 2), segment('Keep Acme.', 7)]) {
  return {
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    protectedTokens: ['RX-7', '0.03%'],
    repeatedTerms: ['Acme'],
    pages: [{ pageId: 'page-1', kind: 'text-native', segments }]
  }
}

function apiError(statusCode) {
  return new APICallError({
    message: `HTTP ${statusCode}`,
    url: 'https://provider.invalid/generate',
    requestBodyValues: {},
    statusCode,
    isRetryable: statusCode === 429 || statusCode >= 500
  })
}

function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function withUtf8Bom(bytes) {
  const prefixed = new Uint8Array(bytes.length + 3)
  prefixed.set([0xef, 0xbb, 0xbf])
  prefixed.set(bytes, 3)
  return prefixed
}

async function waitUntil(predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail('condition was not reached')
}

function memoryCache() {
  const entries = new Map()
  const writes = []
  return {
    entries,
    writes,
    async read(requestHash) {
      return entries.get(requestHash) ?? null
    },
    async write(requestHash, responseHash, bytes) {
      const entry = {
        requestHash,
        responseHash,
        bytes: Uint8Array.from(bytes)
      }
      writes.push(entry)
      entries.set(requestHash, entry)
    }
  }
}

function translator({
  cache = memoryCache(),
  generateObject = async () => ({
    replacements: [
      { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
      { segment: 7, text: 'Conserver Acme.' }
    ]
  }),
  sleep = async () => {},
  onAttempt
} = {}) {
  return {
    cache,
    instance: createPageTranslator({
      model: 'test:translation',
      cache,
      generateObject,
      sleep,
      onAttempt
    })
  }
}

test('the canonical request contains the frozen job context and every source segment budget', async () => {
  let request
  const { instance } = translator({
    generateObject: async (input) => {
      request = JSON.parse(input.prompt)
      return {
        replacements: [
          { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
          { segment: 7, text: 'Conserver Acme.' }
        ]
      }
    }
  })

  const response = await instance.translatePage(plan(), 'page-1', new AbortController().signal)

  assert.deepEqual(request.context, {
    protectedTokens: ['RX-7', '0.03%'],
    repeatedTerms: ['Acme'],
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr'
  })
  assert.deepEqual(request.page, {
    pageId: 'page-1',
    segments: [
      { budget: 23, segment: 2, text: 'Dose RX-7 at 0.03%.' },
      { budget: 12, segment: 7, text: 'Keep Acme.' }
    ]
  })
  assert.match(response.requestHash, /^[a-f0-9]{64}$/)
  assert.match(response.responseHash, /^[a-f0-9]{64}$/)
})

test('each page request protects only its own critical tokens while keeping document context', async () => {
  const sourcePlan = {
    sourceHash: 'b'.repeat(64),
    targetLanguage: 'de',
    protectedTokens: [
      'https://one.test/a',
      'RX-7',
      '5',
      '5',
      'https://two.test/b',
      'ZX-9',
      '8',
      '8'
    ],
    repeatedTerms: ['Acme', 'valve'],
    pages: [
      {
        pageId: 'page-1',
        kind: 'text-native',
        segments: [
          segment('Visit https://one.test/a with RX-7.', 0),
          segment('Refs 5, 5.', 1),
          segment('   ', 2)
        ]
      },
      {
        pageId: 'page-2',
        kind: 'text-native',
        segments: [segment('Visit https://two.test/b with ZX-9.', 0), segment('Refs 8, 8.', 1)]
      }
    ]
  }
  const requests = new Map()
  const { instance } = translator({
    generateObject: async ({ prompt }) => {
      const request = JSON.parse(prompt)
      requests.set(request.page.pageId, { prompt, request })
      return {
        replacements: request.page.segments
          .filter(({ text }) => text.trim().length > 0)
          .map(({ segment: index }) => ({ segment: index, text: `Translated ${index}` }))
      }
    }
  })

  const first = await instance.translatePage(sourcePlan, 'page-1', new AbortController().signal)
  const second = await instance.translatePage(sourcePlan, 'page-2', new AbortController().signal)
  const firstRequest = requests.get('page-1')
  const secondRequest = requests.get('page-2')

  assert.deepEqual(firstRequest.request.context, {
    protectedTokens: ['https://one.test/a', 'RX-7', '5', '5'],
    repeatedTerms: ['Acme', 'valve'],
    sourceHash: 'b'.repeat(64),
    targetLanguage: 'de'
  })
  assert.deepEqual(secondRequest.request.context, {
    protectedTokens: ['https://two.test/b', 'ZX-9', '8', '8'],
    repeatedTerms: ['Acme', 'valve'],
    sourceHash: 'b'.repeat(64),
    targetLanguage: 'de'
  })
  assert.equal(first.requestHash, hashBytes(new TextEncoder().encode(firstRequest.prompt)))
  assert.equal(second.requestHash, hashBytes(new TextEncoder().encode(secondRequest.prompt)))
  assert.notEqual(first.requestHash, second.requestHash)
})

test('page token extraction never fabricates percentages or citations across segment boundaries', async () => {
  const sourcePlan = {
    sourceHash: 'c'.repeat(64),
    targetLanguage: 'fr',
    protectedTokens: ['5%', '[12]'],
    repeatedTerms: [],
    pages: [
      {
        pageId: 'percentage',
        kind: 'text-native',
        segments: [segment('Dose 5', 0), segment('   ', 1), segment('% massique', 2)]
      },
      {
        pageId: 'citation',
        kind: 'text-native',
        segments: [segment('Voir [', 0), segment('12]', 1)]
      }
    ]
  }
  const requests = new Map()
  const { instance } = translator({
    generateObject: async ({ prompt }) => {
      const request = JSON.parse(prompt)
      requests.set(request.page.pageId, request)
      return {
        replacements: request.page.segments
          .filter(({ text }) => text.trim().length > 0)
          .map(({ segment: index }) => ({ segment: index, text: `Translated ${index}` }))
      }
    }
  })

  await instance.translatePage(sourcePlan, 'percentage', new AbortController().signal)
  await instance.translatePage(sourcePlan, 'citation', new AbortController().signal)

  assert.deepEqual(
    {
      citation: requests.get('citation').context.protectedTokens,
      percentage: requests.get('percentage').context.protectedTokens
    },
    {
      citation: ['12'],
      percentage: ['5']
    }
  )
})

test('HTTP 429 and 5xx retry with deterministic backoff for at most three total attempts', async () => {
  for (const statusCode of [429, 500, 503]) {
    let attempts = 0
    const delays = []
    const { instance } = translator({
      generateObject: async () => {
        attempts++
        if (attempts < 3) throw apiError(statusCode)
        return {
          replacements: [
            { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
            { segment: 7, text: 'Conserver Acme.' }
          ]
        }
      },
      sleep: async (ms) => delays.push(ms)
    })

    await instance.translatePage(plan(), 'page-1', new AbortController().signal)
    assert.equal(attempts, 3)
    assert.deepEqual(delays, [250, 500])
  }

  let attempts = 0
  const { instance } = translator({
    generateObject: async () => {
      attempts++
      throw apiError(500)
    }
  })
  await assert.rejects(
    instance.translatePage(plan(), 'page-1', new AbortController().signal),
    (error) => error instanceof RetryPolicyError && error.attempts === 3
  )
  assert.equal(attempts, 3)
})

test('provider attempts are reported with their page id without changing retry behavior', async () => {
  const attempts = []
  let calls = 0
  const { instance } = translator({
    generateObject: async () => {
      calls++
      if (calls < 3) throw apiError(503)
      return {
        replacements: [
          { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
          { segment: 7, text: 'Conserver Acme.' }
        ]
      }
    },
    onAttempt: (pageId, attempt) => attempts.push({ pageId, attempt })
  })

  await instance.translatePage(plan(), 'page-1', new AbortController().signal)

  assert.deepEqual(attempts, [
    { pageId: 'page-1', attempt: 1 },
    { pageId: 'page-1', attempt: 2 },
    { pageId: 'page-1', attempt: 3 }
  ])
})

test('abort, authentication and other HTTP errors never retry', async () => {
  const cases = [
    () => new DOMException('cancelled', 'AbortError'),
    () => apiError(401),
    () => apiError(403),
    () => apiError(400)
  ]

  for (const makeError of cases) {
    let attempts = 0
    const { instance } = translator({
      generateObject: async () => {
        attempts++
        throw makeError()
      }
    })
    await assert.rejects(instance.translatePage(plan(), 'page-1', new AbortController().signal))
    assert.equal(attempts, 1)
  }
})

test('abort wins over a retryable HTTP error and is never wrapped as retry exhaustion', async () => {
  const controller = new AbortController()
  let attempts = 0
  const { instance } = translator({
    generateObject: async () => {
      attempts++
      if (attempts === 3) controller.abort()
      throw apiError(503)
    }
  })

  await assert.rejects(
    instance.translatePage(plan(), 'page-1', controller.signal),
    (error) => error?.name === 'AbortError'
  )
  assert.equal(attempts, 3)
})

test('schema and segment-structure failures never retry or enter the cache', async () => {
  const invalidResponses = [
    {
      replacements: [
        { segment: 2, text: '' },
        { segment: 7, text: 'ok' }
      ]
    },
    {
      replacements: [
        { segment: 2, text: '   ' },
        { segment: 7, text: 'ok' }
      ]
    },
    { replacements: [{ segment: 2, text: 'merged' }] },
    {
      replacements: [
        { segment: 2, text: 'first' },
        { segment: 2, text: 'duplicate' }
      ]
    },
    {
      replacements: [
        { segment: 2, text: 'known' },
        { segment: 99, text: 'unknown' }
      ]
    },
    {
      replacements: [
        { segment: 7, text: 'reordered' },
        { segment: 2, text: 'reordered' }
      ]
    }
  ]

  for (const invalidResponse of invalidResponses) {
    let attempts = 0
    const cache = memoryCache()
    const { instance } = translator({
      cache,
      generateObject: async () => {
        attempts++
        return invalidResponse
      }
    })

    await assert.rejects(
      instance.translatePage(plan(), 'page-1', new AbortController().signal),
      TranslationResponseValidationError
    )
    assert.equal(attempts, 1)
    assert.equal(cache.writes.length, 0)
  }
})

test('empty source segments require no replacement but remain present in the canonical prompt', async () => {
  let request
  const sourcePlan = plan([segment('', 1), segment('Translate me', 4), segment('   ', 9)])
  const { instance } = translator({
    generateObject: async (input) => {
      request = JSON.parse(input.prompt)
      return { replacements: [{ segment: 4, text: 'Traduisez-moi' }] }
    }
  })

  const response = await instance.translatePage(sourcePlan, 'page-1', new AbortController().signal)

  assert.deepEqual(
    request.page.segments.map(({ segment: index, budget }) => ({ index, budget })),
    [
      { index: 1, budget: 0 },
      { index: 4, budget: 15 },
      { index: 9, budget: 4 }
    ]
  )
  assert.deepEqual(response.replacements, [{ segment: 4, text: 'Traduisez-moi' }])
})

test('pages outside the plan and non-native pages fail before a provider call', async () => {
  let calls = 0
  const { instance } = translator({
    generateObject: async () => {
      calls++
      return { replacements: [] }
    }
  })

  await assert.rejects(
    instance.translatePage(plan(), 'missing', new AbortController().signal),
    UnsupportedTranslationPageError
  )
  const blocked = plan()
  blocked.pages[0] = { ...blocked.pages[0], kind: 'ocr-review', segments: [] }
  await assert.rejects(
    instance.translatePage(blocked, 'page-1', new AbortController().signal),
    UnsupportedTranslationPageError
  )
  assert.equal(calls, 0)
})

test('a complete cached response is revalidated and returned without a provider call', async () => {
  const cache = memoryCache()
  let calls = 0
  const first = translator({ cache }).instance
  const initial = await first.translatePage(plan(), 'page-1', new AbortController().signal)
  const resumed = translator({
    cache,
    generateObject: async () => {
      calls++
      throw new Error('provider must not run')
    }
  }).instance

  const recovered = await resumed.translatePage(plan(), 'page-1', resumed.signal)

  assert.deepEqual(recovered, initial)
  assert.equal(calls, 0)
  assert.equal(cache.writes.length, 1)
})

test('cache read and write I/O failures are typed separately from provider failures', async () => {
  let providerCalls = 0
  const readFailure = translator({
    cache: {
      async read() {
        throw new Error('cache index unavailable')
      },
      async write() {
        throw new Error('write must not run')
      }
    },
    generateObject: async () => {
      providerCalls += 1
      return { replacements: [] }
    }
  }).instance

  await assert.rejects(readFailure.translatePage(plan(), 'page-1', readFailure.signal), (error) => {
    assert.equal(error instanceof TranslationResponseCacheError, true)
    assert.equal(error.operation, 'read')
    assert.match(error.message, /cache index unavailable/)
    return true
  })
  assert.equal(providerCalls, 0)

  const writeFailure = translator({
    cache: {
      async read() {
        return null
      },
      async write() {
        throw new Error('cache disk full')
      }
    },
    generateObject: async () => {
      providerCalls += 1
      return {
        replacements: [
          { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
          { segment: 7, text: 'Conserver Acme.' }
        ]
      }
    }
  }).instance

  await assert.rejects(
    writeFailure.translatePage(plan(), 'page-1', writeFailure.signal),
    (error) => {
      assert.equal(error instanceof TranslationResponseCacheError, true)
      assert.equal(error.operation, 'write')
      assert.match(error.message, /cache disk full/)
      return true
    }
  )
  assert.equal(providerCalls, 1)
})

test('a corrupt cache hit fails closed without falling through to the provider', async () => {
  const corruptions = [
    (entry) => ({ ...entry, requestHash: 'f'.repeat(64) }),
    (entry) => ({ ...entry, responseHash: 'f'.repeat(64) }),
    (entry) => {
      const bytes = new TextEncoder().encode(
        '{"replacements":[{"segment":7,"text":"Conserver Acme."},{"segment":2,"text":"Dose."}]}'
      )
      return { ...entry, responseHash: hashBytes(bytes), bytes }
    },
    (entry) => {
      const bytes = new TextEncoder().encode(
        '{ "replacements": [{"segment":2,"text":"Dose."},{"segment":7,"text":"Acme."}] }'
      )
      return { ...entry, responseHash: hashBytes(bytes), bytes }
    }
  ]

  for (const corrupt of corruptions) {
    const cache = memoryCache()
    const initial = translator({ cache }).instance
    const response = await initial.translatePage(plan(), 'page-1', initial.signal)
    cache.entries.set(response.requestHash, corrupt(cache.entries.get(response.requestHash)))
    let calls = 0
    const resumed = translator({
      cache,
      generateObject: async () => {
        calls++
        return { replacements: [] }
      }
    }).instance

    await assert.rejects(
      resumed.translatePage(plan(), 'page-1', resumed.signal),
      TranslationResponseValidationError
    )
    assert.equal(calls, 0)
  }
})

test('a cache hit with a UTF-8 BOM is rejected even when its hash attests those bytes', async () => {
  const cache = memoryCache()
  const seeded = translator({ cache }).instance
  const response = await seeded.translatePage(plan(), 'page-1', seeded.signal)
  const cached = cache.entries.get(response.requestHash)
  const bytes = withUtf8Bom(cached.bytes)
  cache.entries.set(response.requestHash, {
    ...cached,
    responseHash: hashBytes(bytes),
    bytes
  })
  let providerCalls = 0
  const resumed = translator({
    cache,
    generateObject: async () => {
      providerCalls++
      return { replacements: [] }
    }
  }).instance

  await assert.rejects(
    resumed.translatePage(plan(), 'page-1', resumed.signal),
    TranslationResponseValidationError
  )
  assert.equal(providerCalls, 0)
})

test('only a complete validated canonical response is persisted once after retries', async () => {
  const cache = memoryCache()
  let attempts = 0
  const { instance } = translator({
    cache,
    generateObject: async () => {
      attempts++
      if (attempts === 1) throw apiError(503)
      return {
        replacements: [
          { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
          { segment: 7, text: 'Conserver Acme.' }
        ]
      }
    }
  })

  const response = await instance.translatePage(plan(), 'page-1', instance.signal)

  assert.equal(cache.writes.length, 1)
  assert.equal(cache.writes[0].requestHash, response.requestHash)
  assert.equal(cache.writes[0].responseHash, response.responseHash)
  assert.equal(
    new TextDecoder().decode(cache.writes[0].bytes),
    '{"replacements":[{"segment":2,"text":"Dose RX-7 à 0,03 %."},{"segment":7,"text":"Conserver Acme."}]}'
  )
})

test('simultaneous identical requests share one generation and one cache write', async () => {
  const cache = memoryCache()
  let providerCalls = 0
  let releaseProvider
  const providerGate = new Promise((resolve) => {
    releaseProvider = resolve
  })
  const { instance } = translator({
    cache,
    generateObject: async () => {
      providerCalls++
      await providerGate
      return {
        replacements: [
          { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
          { segment: 7, text: 'Conserver Acme.' }
        ]
      }
    }
  })

  const first = instance.translatePage(plan(), 'page-1', new AbortController().signal)
  const second = instance.translatePage(plan(), 'page-1', new AbortController().signal)
  await waitUntil(() => providerCalls >= 1)
  await new Promise((resolve) => setImmediate(resolve))
  const callsBeforeRelease = providerCalls
  releaseProvider()
  const responses = await Promise.all([first, second])

  assert.equal(callsBeforeRelease, 1)
  assert.equal(providerCalls, 1)
  assert.equal(cache.writes.length, 1)
  assert.deepEqual(responses[0], responses[1])
})

test('aborting one joined caller cancels only that wait while the shared request completes', async () => {
  const cache = memoryCache()
  let providerCalls = 0
  let releaseProvider
  const providerGate = new Promise((resolve) => {
    releaseProvider = resolve
  })
  const { instance } = translator({
    cache,
    generateObject: async () => {
      providerCalls++
      await providerGate
      return {
        replacements: [
          { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
          { segment: 7, text: 'Conserver Acme.' }
        ]
      }
    }
  })
  const survivorController = new AbortController()
  const joinerController = new AbortController()
  const survivor = instance.translatePage(plan(), 'page-1', survivorController.signal)
  await waitUntil(() => providerCalls >= 1)
  const joiner = instance.translatePage(plan(), 'page-1', joinerController.signal)
  const joinerRejection = assert.rejects(joiner, (error) => error?.name === 'AbortError')
  await new Promise((resolve) => setImmediate(resolve))

  joinerController.abort()
  await new Promise((resolve) => setImmediate(resolve))
  releaseProvider()

  await joinerRejection
  const response = await survivor
  assert.equal(providerCalls, 1)
  assert.equal(cache.writes.length, 1)
  assert.deepEqual(response.replacements, [
    { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
    { segment: 7, text: 'Conserver Acme.' }
  ])
})

test('a failed shared request is removed so a later call can retry successfully', async () => {
  const cache = memoryCache()
  let providerCalls = 0
  let shouldFail = true
  let releaseFailure
  const failureGate = new Promise((resolve) => {
    releaseFailure = resolve
  })
  const { instance } = translator({
    cache,
    generateObject: async () => {
      providerCalls++
      if (shouldFail) {
        await failureGate
        throw new Error('provider failed')
      }
      return {
        replacements: [
          { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
          { segment: 7, text: 'Conserver Acme.' }
        ]
      }
    }
  })

  const first = instance.translatePage(plan(), 'page-1', new AbortController().signal)
  const second = instance.translatePage(plan(), 'page-1', new AbortController().signal)
  await waitUntil(() => providerCalls >= 1)
  await new Promise((resolve) => setImmediate(resolve))
  releaseFailure()
  const failed = await Promise.allSettled([first, second])

  assert.deepEqual(
    failed.map(({ status }) => status),
    ['rejected', 'rejected']
  )
  assert.equal(providerCalls, 1)
  shouldFail = false

  const recovered = await instance.translatePage(plan(), 'page-1', new AbortController().signal)
  assert.equal(providerCalls, 2)
  assert.equal(cache.writes.length, 1)
  assert.equal(recovered.replacements.length, 2)
})

test('when every caller abandons a shared request its permit and in-flight entry are released', async () => {
  const cache = memoryCache()
  let providerCalls = 0
  let blockProvider = true
  const { instance } = translator({
    cache,
    generateObject: async ({ abortSignal }) => {
      providerCalls++
      if (blockProvider) {
        await new Promise((_, reject) => {
          const rejectAbort = () => reject(abortSignal.reason)
          if (abortSignal.aborted) rejectAbort()
          else abortSignal.addEventListener('abort', rejectAbort, { once: true })
        })
      }
      return {
        replacements: [
          { segment: 2, text: 'Dose RX-7 à 0,03 %.' },
          { segment: 7, text: 'Conserver Acme.' }
        ]
      }
    }
  })
  const firstController = new AbortController()
  const secondController = new AbortController()
  const first = instance.translatePage(plan(), 'page-1', firstController.signal)
  const second = instance.translatePage(plan(), 'page-1', secondController.signal)
  const abandoned = Promise.allSettled([first, second])
  await waitUntil(() => providerCalls >= 1)
  await new Promise((resolve) => setImmediate(resolve))

  firstController.abort()
  secondController.abort()
  const abandonedResults = await abandoned
  assert.deepEqual(
    abandonedResults.map(({ status }) => status),
    ['rejected', 'rejected']
  )

  blockProvider = false
  const recovered = await instance.translatePage(plan(), 'page-1', new AbortController().signal)
  assert.equal(providerCalls, 2)
  assert.equal(cache.writes.length, 1)
  assert.equal(recovered.replacements.length, 2)
})

test('each translator permits at most two provider page calls in flight', async () => {
  let active = 0
  let peak = 0
  const releases = []
  const generateObject = async (input) => {
    const pageId = JSON.parse(input.prompt).page.pageId
    active++
    peak = Math.max(peak, active)
    await new Promise((resolve) => releases.push(resolve))
    active--
    return { replacements: [{ segment: 0, text: `Traduit ${pageId}` }] }
  }
  const pages = ['page-1', 'page-2', 'page-3'].map((pageId) => ({
    pageId,
    kind: 'text-native',
    segments: [segment(`Source ${pageId}`, 0)]
  }))
  const sourcePlan = { ...plan(), pages }
  const { instance } = translator({ generateObject })
  const calls = pages.map(({ pageId }) =>
    instance.translatePage(sourcePlan, pageId, instance.signal)
  )

  await waitUntil(() => active === 2)
  assert.equal(active, 2)
  assert.equal(peak, 2)
  releases.shift()()
  await waitUntil(() => releases.length === 2)
  assert.equal(active, 2)
  releases.shift()()
  releases.shift()()
  await Promise.all(calls)
  assert.equal(peak, 2)
})

test('job abort removes queued page calls before they can reach the provider', async () => {
  let providerCalls = 0
  const releases = []
  const pages = ['page-1', 'page-2', 'page-3'].map((pageId) => ({
    pageId,
    kind: 'text-native',
    segments: [segment(`Source ${pageId}`, 0)]
  }))
  const sourcePlan = { ...plan(), pages }
  const { instance } = translator({
    generateObject: async (input) => {
      providerCalls++
      const pageId = JSON.parse(input.prompt).page.pageId
      await new Promise((resolve) => releases.push(resolve))
      return { replacements: [{ segment: 0, text: `Traduit ${pageId}` }] }
    }
  })
  const running = pages.map(({ pageId }) =>
    instance.translatePage(sourcePlan, pageId, instance.signal)
  )

  await waitUntil(() => providerCalls === 2)
  instance.abort()
  await assert.rejects(running[2], (error) => error?.name === 'AbortError')
  assert.equal(providerCalls, 2)
  for (const release of releases) release()
  await Promise.allSettled(running.slice(0, 2))
})

test('job abort cancels one coalesced provider operation for every joined caller', async () => {
  const cache = memoryCache()
  let providerCalls = 0
  const { instance } = translator({
    cache,
    generateObject: async ({ abortSignal }) => {
      providerCalls++
      await new Promise((_, reject) => {
        const rejectAbort = () => reject(abortSignal.reason)
        if (abortSignal.aborted) rejectAbort()
        else abortSignal.addEventListener('abort', rejectAbort, { once: true })
      })
      return { replacements: [] }
    }
  })
  const first = instance.translatePage(plan(), 'page-1', new AbortController().signal)
  const second = instance.translatePage(plan(), 'page-1', new AbortController().signal)
  const outcomes = Promise.allSettled([first, second])
  await waitUntil(() => providerCalls >= 1)
  await new Promise((resolve) => setImmediate(resolve))

  instance.abort()
  const settled = await outcomes

  assert.equal(providerCalls, 1)
  assert.equal(cache.writes.length, 0)
  assert.deepEqual(
    settled.map(({ status, reason }) => [status, reason?.name]),
    [
      ['rejected', 'AbortError'],
      ['rejected', 'AbortError']
    ]
  )
})

test('job abort prevents new provider calls while complete cache hits remain readable', async () => {
  const cache = memoryCache()
  const seeded = translator({ cache }).instance
  const cached = await seeded.translatePage(plan(), 'page-1', seeded.signal)
  const sourcePlan = {
    ...plan(),
    pages: [
      ...plan().pages,
      {
        pageId: 'page-2',
        kind: 'text-native',
        segments: [segment('Second page', 0)]
      }
    ]
  }
  let calls = 0
  const resumed = translator({
    cache,
    generateObject: async () => {
      calls++
      return { replacements: [{ segment: 0, text: 'Deuxième page' }] }
    }
  }).instance
  resumed.abort()

  assert.deepEqual(await resumed.translatePage(plan(), 'page-1', resumed.signal), cached)
  await assert.rejects(
    resumed.translatePage(sourcePlan, 'page-2', resumed.signal),
    (error) => error?.name === 'AbortError'
  )
  assert.equal(calls, 0)
})
