import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, test } from 'node:test'
import { APICallError } from 'ai'
import { createServer } from 'vite'

let server
let createPageTranslator
let RetryPolicyError
let TranslationResponseValidationError
let UnsupportedTranslationPageError

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ createPageTranslator, TranslationResponseValidationError, UnsupportedTranslationPageError } =
    await server.ssrLoadModule('/src/renderer/src/translation/provider.ts'))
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
  sleep = async () => {}
} = {}) {
  return {
    cache,
    instance: createPageTranslator({
      model: 'test:translation',
      cache,
      generateObject,
      sleep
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
