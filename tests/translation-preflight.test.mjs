import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'

let server
let buildTranslationDocumentPlan
let preflightTranslationDocument
let runWithTranslationPreflight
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
  ;({ buildTranslationDocumentPlan, preflightTranslationDocument, runWithTranslationPreflight } =
    await server.ssrLoadModule('/src/renderer/src/translation/preflight.ts'))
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

test('preflight blocks every selected OCR-review or unsupported page before translation starts', () => {
  for (const blockedPage of [
    { pageId: 'scan', segments: [], ocrWords: [ocrWord] },
    { pageId: 'unreadable', segments: [], ocrWords: [] }
  ]) {
    let providerCalls = 0
    const provider = async (plan) => {
      providerCalls++
      return plan
    }
    assert.throws(
      () =>
        runWithTranslationPreflight(
          {
            sourceHash: 'a'.repeat(64),
            targetLanguage: 'fr',
            pages: [{ pageId: 'native', segments: [segment('Ready')] }, blockedPage]
          },
          provider
        ),
      new RegExp(`${blockedPage.pageId}: (ocr-review|unsupported)`)
    )
    assert.equal(providerCalls, 0)
  }
})

test('the production preflight boundary calls its consumer once for text-native pages', async () => {
  let providerCalls = 0
  const result = await runWithTranslationPreflight(
    {
      sourceHash: '3'.repeat(64),
      targetLanguage: 'fr',
      pages: [{ pageId: 'native', segments: [segment('Ready')] }]
    },
    async (plan) => {
      providerCalls++
      return plan.pages[0].pageId
    }
  )

  assert.equal(result, 'native')
  assert.equal(providerCalls, 1)
})

test('critical tokens preserve multiplicity across decimal punctuation and percent spacing', () => {
  const source = 'Dose 0.03% — refs 5, 5 — https://example.test/a'
  const translated = 'Dose 0,03 % ; références 5 et 5 ; https://example.test/a'

  assert.deepEqual(compareCriticalTokens(source, translated), [])
  assert.deepEqual(extractCriticalTokens(source), ['0.03%', '5', '5', 'https://example.test/a'])
})

test('ambiguous three-digit groups preserve their decimal or thousands separator', () => {
  assert.deepEqual(compareCriticalTokens('Dose 1,234 mg', 'Dose 1.234 mg'), [
    { token: '1,234', expected: 1, actual: 0 },
    { token: '1.234', expected: 0, actual: 1 }
  ])
  assert.deepEqual(compareCriticalTokens('Dose 1,234%', 'Dose 1.234 %'), [
    { token: '1,234%', expected: 1, actual: 0 },
    { token: '1.234%', expected: 0, actual: 1 }
  ])
})

test('three-digit fractions with a zero integer normalize decimal punctuation', () => {
  assert.deepEqual(
    compareCriticalTokens('Dose 0.125 mg and -0.125 mg', 'Dose 0,125 mg et -0,125 mg'),
    []
  )
  assert.deepEqual(compareCriticalTokens('Dose 0.125% and -0.125%', 'Dose 0,125 % et -0,125 %'), [])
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

test('all-caps identifiers require Unicode lexical boundaries', () => {
  assert.deepEqual(extractCriticalTokens('fooPDFreader PDFscape PDF ABC_9 ISO-9001'), [
    'PDF',
    'ABC_9',
    'ISO-9001'
  ])
})

test('a unique sentence-initial capitalized word is not treated as a proper name by itself', () => {
  const plan = buildTranslationDocumentPlan({
    sourceHash: 'e'.repeat(64),
    targetLanguage: 'fr',
    pages: [{ pageId: 'proper-name', segments: [segment('Acme launches.')] }]
  })

  assert.deepEqual(plan.repeatedTerms, [])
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
  assert.deepEqual(plan.repeatedTerms, ['Acme', 'valve', 'Paris', 'at'])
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

  assert.deepEqual(second.repeatedTerms, ['Nova', 'Berlin'])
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

test('a document plan is deeply frozen at runtime', () => {
  const plan = buildTranslationDocumentPlan({
    sourceHash: '4'.repeat(64),
    targetLanguage: 'fr',
    pages: [{ pageId: 'frozen', segments: [segment('Acme value 5')] }]
  })

  assert.equal(Object.isFrozen(plan), true)
  assert.equal(Object.isFrozen(plan.protectedTokens), true)
  assert.equal(Object.isFrozen(plan.repeatedTerms), true)
  assert.equal(Object.isFrozen(plan.pages), true)
  assert.equal(Object.isFrozen(plan.pages[0]), true)
  assert.equal(Object.isFrozen(plan.pages[0].segments), true)
  assert.equal(Object.isFrozen(plan.pages[0].segments[0]), true)
  assert.equal(Object.isFrozen(plan.pages[0].segments[0].rect), true)
  assert.throws(() => {
    plan.targetLanguage = 'de'
  }, TypeError)
  assert.throws(() => {
    plan.pages.push({ pageId: 'later', kind: 'unsupported', segments: [] })
  }, TypeError)
  assert.throws(() => {
    plan.pages[0].segments[0].rect.x = 0.9
  }, TypeError)
  assert.equal(plan.targetLanguage, 'fr')
  assert.equal(plan.pages.length, 1)
  assert.equal(plan.pages[0].segments[0].rect.x, 0.1)
})
