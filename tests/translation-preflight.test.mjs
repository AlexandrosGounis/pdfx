import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'

let server
let buildTranslationDocumentPlan
let preflightTranslationDocument
let classifyPageSegments
let compareCriticalTokens
let extractCriticalTokens

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ buildTranslationDocumentPlan, preflightTranslationDocument } = await server.ssrLoadModule(
    '/src/renderer/src/translation/preflight.ts'
  ))
  ;({ classifyPageSegments } = await server.ssrLoadModule('/src/renderer/src/ai/page-segments.ts'))
  ;({ compareCriticalTokens, extractCriticalTokens } = await server.ssrLoadModule(
    '/src/renderer/src/translation/critical-tokens.ts'
  ))
})

after(async () => {
  await server?.close()
})

function segment(text, index = 0) {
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

const ocrWord = {
  text: 'scanned',
  x: 0.1,
  y: 0.1,
  w: 0.2,
  h: 0.05
}

test('page classification keeps text native and only flags OCR availability for review', () => {
  const nativeSegment = segment('Native text')

  assert.deepEqual(classifyPageSegments([nativeSegment], [ocrWord]), {
    kind: 'text-native',
    segments: [nativeSegment]
  })
  assert.deepEqual(classifyPageSegments([], [ocrWord]), {
    kind: 'ocr-review',
    segments: []
  })
  assert.deepEqual(classifyPageSegments([], []), {
    kind: 'unsupported',
    segments: []
  })
})

test('preflight blocks every selected OCR-review or unsupported page before translation starts', async () => {
  for (const blockedPage of [
    { pageId: 'scan', segments: [], ocrWords: [ocrWord] },
    { pageId: 'unreadable', segments: [], ocrWords: [] }
  ]) {
    let providerCalls = 0
    const provider = async (plan) => {
      providerCalls++
      return plan
    }
    const beginTranslation = async (input) => {
      const plan = preflightTranslationDocument(input)
      return provider(plan)
    }

    await assert.rejects(
      beginTranslation({
        sourceHash: 'a'.repeat(64),
        targetLanguage: 'fr',
        pages: [{ pageId: 'native', segments: [segment('Ready')] }, blockedPage]
      }),
      new RegExp(`${blockedPage.pageId}: (ocr-review|unsupported)`)
    )
    assert.equal(providerCalls, 0)
  }
})

test('critical tokens preserve multiplicity across decimal punctuation and percent spacing', () => {
  const source = 'Dose 0.03% — refs 5, 5 — https://example.test/a'
  const translated = 'Dose 0,03 % ; références 5 et 5 ; https://example.test/a'

  assert.deepEqual(compareCriticalTokens(source, translated), [])
  assert.deepEqual(extractCriticalTokens(source), ['0.03%', '5', '5', 'https://example.test/a'])
})

test('a missing repeated citation blocks the candidate', () => {
  assert.deepEqual(compareCriticalTokens('Refs 5, 5', 'Réf. 5'), [
    { token: '5', expected: 2, actual: 1 }
  ])
})

test('critical extraction covers identifiers and markers but never ordinary words', () => {
  assert.deepEqual(
    extractCriticalTokens(
      'Ordinary words Acme Paris; https://example.test/a. Form W-2, W2, ABC/12, ID ABC_9, ® ™ ©, [12], ⁵.'
    ),
    ['https://example.test/a', 'W-2', 'W2', 'ABC/12', 'ID', 'ABC_9', '®', '™', '©', '[12]', '⁵']
  )
  assert.deepEqual(extractCriticalTokens('Dose refs ordinary Acme Paris'), [])
})

test('a unique sentence-initial proper-name candidate is frozen conservatively', () => {
  const plan = buildTranslationDocumentPlan({
    sourceHash: 'e'.repeat(64),
    targetLanguage: 'fr',
    pages: [{ pageId: 'proper-name', segments: [segment('Acme launches.')] }]
  })

  assert.deepEqual(plan.repeatedTerms, ['Acme'])
})

test('hyphenated proper-name candidates retain their source spelling', () => {
  const plan = buildTranslationDocumentPlan({
    sourceHash: '2'.repeat(64),
    targetLanguage: 'fr',
    pages: [{ pageId: 'hyphenated-name', segments: [segment("Jean-Pierre meets O'Connor.")] }]
  })

  assert.deepEqual(plan.repeatedTerms, ['Jean-Pierre', "O'Connor"])
})

test('repeated short terms are frozen instead of being silently dropped', () => {
  const plan = buildTranslationDocumentPlan({
    sourceHash: '1'.repeat(64),
    targetLanguage: 'fr',
    pages: [{ pageId: 'short-term', segments: [segment('AI lab. AI lab.')] }]
  })

  assert.deepEqual(plan.repeatedTerms, ['AI', 'lab'])
})

test('document context freezes every page in source order with stable first-seen casing', () => {
  const input = {
    sourceHash: 'b'.repeat(64),
    targetLanguage: 'fr',
    pages: [
      {
        pageId: 'page-1',
        segments: [segment('The Acme valve serves Paris. Acme valve ships RX-7 at 0.03%.', 0)]
      },
      {
        pageId: 'page-2',
        segments: [segment('Use ACME valve at 0,03 % under ISO-9001.', 0)]
      }
    ]
  }

  const plan = buildTranslationDocumentPlan(input)

  assert.equal(plan.sourceHash, input.sourceHash)
  assert.equal(plan.targetLanguage, 'fr')
  assert.deepEqual(plan.protectedTokens, ['RX-7', '0.03%', 'ACME', '0.03%', 'ISO-9001'])
  assert.deepEqual(plan.repeatedTerms, ['The', 'Acme', 'valve', 'Paris', 'at', 'Use'])
  assert.deepEqual(
    plan.pages.map(({ pageId, kind }) => ({ pageId, kind })),
    [
      { pageId: 'page-1', kind: 'text-native' },
      { pageId: 'page-2', kind: 'text-native' }
    ]
  )
  assert.deepEqual(preflightTranslationDocument(input), plan)
})

test('document context is job-local and never remembers an earlier plan', () => {
  buildTranslationDocumentPlan({
    sourceHash: 'c'.repeat(64),
    targetLanguage: 'fr',
    pages: [{ pageId: 'first', segments: [segment('Meet Acme in Paris. Acme returns.')] }]
  })

  const second = buildTranslationDocumentPlan({
    sourceHash: 'd'.repeat(64),
    targetLanguage: 'de',
    pages: [{ pageId: 'second', segments: [segment('Meet Nova in Berlin. Nova returns.')] }]
  })

  assert.deepEqual(second.repeatedTerms, ['Meet', 'Nova', 'Berlin'])
  assert.equal(second.repeatedTerms.includes('Acme'), false)
  assert.equal(second.repeatedTerms.includes('Paris'), false)
})

test('a plan keeps its frozen segment snapshot when the extraction input changes', () => {
  const extracted = segment('Acme value 5')
  const plan = buildTranslationDocumentPlan({
    sourceHash: 'f'.repeat(64),
    targetLanguage: 'fr',
    pages: [{ pageId: 'snapshot', segments: [extracted] }]
  })

  extracted.text = 'Changed value 9'
  extracted.rect.x = 0.9

  assert.equal(plan.pages[0].segments[0].text, 'Acme value 5')
  assert.equal(plan.pages[0].segments[0].rect.x, 0.1)
  assert.deepEqual(plan.protectedTokens, ['5'])
})
