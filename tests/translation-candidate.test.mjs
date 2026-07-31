import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, test } from 'node:test'
import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas'
import fontkit from '@pdf-lib/fontkit'
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFRef,
  PDFString,
  degrees
} from 'pdf-lib'
import 'pdfjs-dist/legacy/build/pdf.mjs'
import { createServer } from 'vite'
import {
  buildFormArtworkFixture,
  buildTranslationFixture
} from './helpers/translation-fixtures.mjs'

let server
let buildPdf
let buildPdfx
let buildPageCandidate
let candidateBlobMatchesHash
let candidateBytesMatchHash
let comparePageArtwork
let extractPageSegments
let isCandidateEligible
let loadSource
let measureRenderedInkColor
let pagesFromSource
let prepareExportPage
let rewritePageSegments
let rewritePageSegmentsDetailed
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
    buildPageCandidate,
    candidateBlobMatchesHash,
    candidateBytesMatchHash,
    isCandidateEligible,
    validatePageCandidate
  } = await server.ssrLoadModule('/src/renderer/src/translation/candidate.ts'))
  ;({ buildPdf, buildPdfx } = await server.ssrLoadModule('/src/renderer/src/pdfx/build.ts'))
  ;({ comparePageArtwork, measureRenderedInkColor } = await server.ssrLoadModule(
    '/src/renderer/src/translation/qa-artwork.ts'
  ))
  ;({ extractPageSegments } = await server.ssrLoadModule('/src/renderer/src/ai/page-segments.ts'))
  ;({ loadSource, pagesFromSource } = await server.ssrLoadModule(
    '/src/renderer/src/pdfx/source.ts'
  ))
  ;({ prepareExportPage } = await server.ssrLoadModule('/src/renderer/src/pdfx/export-pages.ts'))
  ;({ rewritePageSegments, rewritePageSegmentsDetailed } = await server.ssrLoadModule(
    '/src/renderer/src/pdfx/translate.ts'
  ))
})

after(async () => {
  await server?.close()
  globalThis.document = originalDocument
  globalThis.DOMMatrix = originalDOMMatrix
  globalThis.fetch = originalFetch
  globalThis.ImageData = originalImageData
  globalThis.Path2D = originalPath2D
})

async function pageFixture(name, pageId = name, pageIndex = 0) {
  const bytes = Uint8Array.from(await buildTranslationFixture(name))
  const { source, sizes } = await loadSource(bytes)
  const [entry] = pagesFromSource(source, sizes, [pageIndex])
  entry.id = pageId
  const segments = await extractPageSegments(entry)
  return { bytes, entry, segments }
}

async function disposeFixture(fixture) {
  await fixture.entry.source.pdf.destroy().catch(() => undefined)
}

function responseFor(segments, textFor = (segment) => segment.text) {
  return {
    requestHash: 'a'.repeat(64),
    responseHash: 'b'.repeat(64),
    replacements: segments.map((segment) => ({
      segment: segment.index,
      text: textFor(segment)
    }))
  }
}

async function mutatePdf(bytes, mutate) {
  const doc = await PDFDocument.load(bytes)
  await mutate(doc)
  return Uint8Array.from(await doc.save())
}

async function documentWithFixtureFont(size = [360, 160]) {
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)
  const font = await doc.embedFont(fs.readFileSync('resources/pdf/DejaVuSans.ttf'))
  const page = doc.addPage(size)
  return { doc, font, page }
}

function blockingCodes(candidate) {
  return candidate.issues
    .filter((issue) => issue.severity === 'blocking')
    .map((issue) => issue.code)
}

async function resolvedAnnotationDestination(pdf, annotation) {
  return typeof annotation.dest === 'string' ? pdf.getDestination(annotation.dest) : annotation.dest
}

function sourceExportPages(bytes, pageCount, sourceKey = 'navigation-source') {
  return Array.from({ length: pageCount }, (_, pageIndex) => ({
    kind: 'source',
    bytes,
    sourceKey,
    pageIndex
  }))
}

test('builds an owned immutable candidate without mutating the visible page source', async () => {
  const fixture = await pageFixture('multi-run-reflow')
  try {
    const sourceBefore = Uint8Array.from(fixture.entry.source.bytes)
    const candidate = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response: responseFor(fixture.segments, () => 'Version française plus longue')
    })

    assert.deepEqual(fixture.entry.source.bytes, sourceBefore)
    assert.notStrictEqual(candidate.bytes, fixture.entry.source.bytes)
    assert.match(candidate.hash, /^[a-f0-9]{64}$/)
    assert.equal(await candidateBytesMatchHash(candidate), true)
    assert.equal(candidate.pageId, fixture.entry.id)
    assert.equal(candidate.guarantees.linguistic, 'not-reviewed')
    assert.equal(await isCandidateEligible(candidate), true)

    const first = candidate.bytes[0]
    fixture.entry.source.bytes[0] ^= 0xff
    assert.equal(candidate.bytes[0], first)
  } finally {
    await disposeFixture(fixture)
  }
})

test('freezes candidate metadata and returns a fresh byte clone on every read', async () => {
  const fixture = await pageFixture('multi-run-reflow')
  try {
    const candidate = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response: responseFor(fixture.segments, () => 'Version française plus longue')
    })
    const firstRead = candidate.bytes
    const originalByte = firstRead[0]
    firstRead[0] ^= 0xff

    assert.notStrictEqual(candidate.bytes, firstRead)
    assert.equal(candidate.bytes[0], originalByte)
    assert.equal(Object.isFrozen(candidate), true)
    assert.equal(Object.isFrozen(candidate.guarantees), true)
    assert.equal(Object.isFrozen(candidate.issues), true)
    assert.throws(() => {
      candidate.guarantees.pdfStructure = 'failed'
    }, TypeError)
    assert.throws(() => {
      candidate.issues.push({
        code: 'font-fit',
        severity: 'blocking',
        pageId: candidate.pageId,
        message: 'forged'
      })
    }, TypeError)

    const blocked = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response: {
        requestHash: 'a'.repeat(64),
        responseHash: 'b'.repeat(64),
        replacements: []
      }
    })
    assert.equal(Object.isFrozen(blocked.issues[0]), true)
    assert.throws(() => {
      blocked.issues[0].message = 'mutated'
    }, TypeError)

    assert.equal(await candidateBytesMatchHash(candidate), true)
    assert.equal(await candidateBlobMatchesHash(firstRead, candidate.hash), false)
    assert.equal(await isCandidateEligible(candidate), true)
    assert.equal(await isCandidateEligible({ ...candidate }), false)
    assert.equal(
      await isCandidateEligible({
        ...candidate,
        bytes: firstRead
      }),
      false
    )
    assert.equal(
      await isCandidateEligible({
        ...candidate,
        hash: '0'.repeat(64)
      }),
      false
    )
  } finally {
    await disposeFixture(fixture)
  }
})

test('keeps the legacy rewrite wrapper byte-for-byte compatible with detailed output', async (t) => {
  // pdf-lib timestamps each independent generation to the second. Keep the clock identical so
  // this strict byte comparison measures wrapper compatibility instead of a second rollover.
  t.mock.timers.enable({
    apis: ['Date'],
    now: new Date('2026-07-31T12:00:00Z')
  })

  const fixture = await pageFixture('accent-fallback')
  try {
    const replacements = fixture.segments.map((segment) => ({
      segment,
      text: 'Débridement et sécurité renforcée'
    }))
    const legacy = await rewritePageSegments(fixture.entry, replacements, fixture.segments, {})
    const detailed = await rewritePageSegmentsDetailed(
      fixture.entry,
      replacements,
      fixture.segments,
      {}
    )

    assert.deepEqual(legacy, detailed.bytes)
    assert.ok(detailed.diagnostics.minimumScale > 0)
    assert.deepEqual(detailed.diagnostics.unresolvedSegments, [])
    assert.deepEqual(detailed.diagnostics.fallbackSegments, [fixture.segments[0].index])
  } finally {
    await disposeFixture(fixture)
    t.mock.timers.reset()
  }
})

test('blocks unknown, missing, duplicate, and reordered replacement indices before rewrite', async () => {
  const fixture = await pageFixture('source-colour')
  try {
    const index = fixture.segments[0].index
    const invalidResponses = [
      [{ segment: index + 99, text: 'Inconnu' }],
      [],
      [
        { segment: index, text: 'Premier' },
        { segment: index, text: 'Doublon' }
      ]
    ]
    for (const replacements of invalidResponses) {
      const candidate = await buildPageCandidate({
        pageId: fixture.entry.id,
        entry: fixture.entry,
        segments: fixture.segments,
        response: {
          requestHash: 'a'.repeat(64),
          responseHash: 'b'.repeat(64),
          replacements
        }
      })
      assert.ok(blockingCodes(candidate).includes('unknown-segment'))
      assert.equal(await isCandidateEligible(candidate), false)
      assert.deepEqual(candidate.bytes, fixture.bytes)
    }

    const citation = await pageFixture('superscript-citation')
    try {
      const reversed = [...responseFor(citation.segments).replacements].reverse()
      const candidate = await buildPageCandidate({
        pageId: citation.entry.id,
        entry: citation.entry,
        segments: citation.segments,
        response: {
          requestHash: 'a'.repeat(64),
          responseHash: 'b'.repeat(64),
          replacements: reversed
        }
      })
      assert.ok(blockingCodes(candidate).includes('unknown-segment'))
      assert.equal(await isCandidateEligible(candidate), false)
    } finally {
      await disposeFixture(citation)
    }
  } finally {
    await disposeFixture(fixture)
  }
})

test('reanchors a complete unchanged superscript response once beside translated text', async () => {
  const fixture = await pageFixture('superscript-citation')
  try {
    const sourceMain = fixture.segments.find((segment) => segment.text !== '5')
    const sourceNote = fixture.segments.find((segment) => segment.text === '5')
    assert.ok(sourceMain)
    assert.ok(sourceNote)
    assert.ok(Math.abs(sourceMain.baselineX * fixture.entry.width - 42) < 0.1)
    assert.ok(Math.abs(sourceNote.baselineX * fixture.entry.width - 225) < 0.1)

    const candidate = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response: responseFor(fixture.segments, (segment) =>
        segment.text === '5' ? '5' : 'into 2 categories'
      )
    })
    assert.equal(await isCandidateEligible(candidate), true, JSON.stringify(candidate.issues))
    assert.equal(candidate.guarantees.pdfStructure, 'passed')

    const loaded = await loadSource(candidate.bytes)
    try {
      const [entry] = pagesFromSource(loaded.source, loaded.sizes, [0])
      const segments = await extractPageSegments(entry)
      const translated = segments.find((segment) => segment.text === 'into 2 categories')
      const notes = segments.filter((segment) => segment.text === '5')
      assert.ok(translated)
      assert.equal(notes.length, 1)
      const note = notes[0]
      const translatedRight = translated.baselineX * entry.width + translated.widthPts
      const horizontalGap = note.baselineX * entry.width - translatedRight
      assert.ok(
        Math.abs(horizontalGap) < 2,
        `superscript gap ${horizontalGap.toFixed(3)}pt must stay beside translated text`
      )
      assert.ok(note.baselineX * entry.width < 210, 'superscript must move from source x=225')
      const sourceBaselineDelta =
        (sourceNote.baselineY - sourceMain.baselineY) * fixture.entry.height
      const candidateBaselineDelta = (note.baselineY - translated.baselineY) * entry.height
      assert.ok(
        Math.abs(candidateBaselineDelta - sourceBaselineDelta) < 0.75,
        `superscript baseline delta changed from ${sourceBaselineDelta.toFixed(3)}pt to ${candidateBaselineDelta.toFixed(3)}pt`
      )
    } finally {
      await loaded.source.pdf.destroy()
    }
  } finally {
    await disposeFixture(fixture)
  }
})

test('reanchors every structured citation marker once with its source baseline and style', async () => {
  const cases = [
    ['superscript-citation', '5'],
    ['superscript-unicode', '⁵'],
    ['superscript-bracketed', '[5]'],
    ['superscript-parenthesized', '(5)'],
    ['superscript-dagger', '†']
  ]

  for (const [fixtureName, marker] of cases) {
    const fixture = await pageFixture(fixtureName)
    try {
      const sourceMain = fixture.segments.find((segment) => segment.text !== marker)
      const sourceMarker = fixture.segments.find((segment) => segment.text === marker)
      assert.ok(sourceMain, `${marker}: source text`)
      assert.ok(sourceMarker, `${marker}: source marker`)

      const candidate = await buildPageCandidate({
        pageId: fixture.entry.id,
        entry: fixture.entry,
        segments: fixture.segments,
        response: responseFor(fixture.segments, (segment) =>
          segment.text === marker ? marker : 'into 2 categories'
        )
      })
      assert.equal(
        await isCandidateEligible(candidate),
        true,
        `${marker}: ${JSON.stringify(candidate.issues)}`
      )

      const loaded = await loadSource(candidate.bytes)
      try {
        const [entry] = pagesFromSource(loaded.source, loaded.sizes, [0])
        const segments = await extractPageSegments(entry)
        const translated = segments.find((segment) => segment.text === 'into 2 categories')
        const markers = segments.filter((segment) => segment.text === marker)
        assert.ok(translated, `${marker}: translated text`)
        assert.equal(markers.length, 1, `${marker}: marker multiplicity`)
        const outputMarker = markers[0]
        const translatedRight = translated.baselineX * entry.width + translated.widthPts
        const horizontalGap = outputMarker.baselineX * entry.width - translatedRight
        assert.ok(
          Math.abs(horizontalGap) < 2,
          `${marker}: horizontal gap ${horizontalGap.toFixed(3)}pt`
        )
        const sourceBaselineDelta =
          (sourceMarker.baselineY - sourceMain.baselineY) * fixture.entry.height
        const candidateBaselineDelta =
          (outputMarker.baselineY - translated.baselineY) * entry.height
        assert.ok(
          Math.abs(candidateBaselineDelta - sourceBaselineDelta) < 0.75,
          `${marker}: baseline delta ${candidateBaselineDelta.toFixed(3)}pt`
        )
        assert.equal(outputMarker.family, sourceMarker.family, `${marker}: family`)
        assert.equal(outputMarker.bold, sourceMarker.bold, `${marker}: weight`)
        assert.equal(outputMarker.italic, sourceMarker.italic, `${marker}: italic`)
        assert.equal(outputMarker.condensed, sourceMarker.condensed, `${marker}: condensed`)
        assert.ok(
          Math.abs(outputMarker.fontSize - sourceMarker.fontSize) < 0.25,
          `${marker}: font size`
        )
      } finally {
        await loaded.source.pdf.destroy()
      }
    } finally {
      await disposeFixture(fixture)
    }
  }
})

test('rewrites a nested-Form segment without reporting a font fallback', async () => {
  const fixture = await pageFixture('nested-form-font-only')
  try {
    assert.equal(fixture.segments.length, 1)
    const sourceDoc = await PDFDocument.load(fixture.bytes)
    const pageFonts = sourceDoc.getPage(0).node.Resources()?.lookup(PDFName.of('Font'))
    assert.equal(pageFonts?.entries().length ?? 0, 0)
    const rewritten = await rewritePageSegmentsDetailed(
      fixture.entry,
      fixture.segments.map((segment) => ({
        segment,
        text: 'Nested form translation'
      })),
      fixture.segments
    )
    assert.deepEqual(rewritten.diagnostics.fallbackSegments, [])

    const candidate = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response: responseFor(fixture.segments, () => 'Nested form translation')
    })
    assert.equal(await isCandidateEligible(candidate), true, JSON.stringify(candidate.issues))
  } finally {
    await disposeFixture(fixture)
  }
})

test('blocks a candidate that drops source link annotations', async () => {
  const fixture = await pageFixture('link-annotation', 'link-annotation', 1)
  try {
    const response = responseFor(fixture.segments)
    const preserved = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response
    })
    const withoutAnnotations = await mutatePdf(preserved.bytes, (doc) => {
      doc.getPage(0).node.delete(PDFName.of('Annots'))
    })
    const candidate = await validatePageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response,
      candidateBytes: withoutAnnotations,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })

    assert.ok(
      candidate.issues.some(
        (issue) =>
          issue.severity === 'blocking' &&
          issue.code === 'page-geometry' &&
          /annotation/i.test(issue.message)
      ),
      JSON.stringify(candidate.issues)
    )
    assert.equal(await isCandidateEligible(candidate), false)
  } finally {
    await disposeFixture(fixture)
  }
})

test('blocks changed link actions, URIs, and destinations', async () => {
  const fixture = await pageFixture('link-annotation', 'link-annotation', 1)
  try {
    const response = responseFor(fixture.segments)
    const preserved = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response
    })
    const changedSubtype = await mutatePdf(preserved.bytes, (doc) => {
      const annots = doc.getPage(0).node.Annots()
      const annotation = doc.context.lookup(annots.get(0))
      annotation.set(PDFName.of('Subtype'), PDFName.of('Text'))
    })
    const changedRect = await mutatePdf(preserved.bytes, (doc) => {
      const annots = doc.getPage(0).node.Annots()
      const annotation = doc.context.lookup(annots.get(0))
      annotation.set(PDFName.of('Rect'), doc.context.obj([41, 96, 172, 122]))
    })
    const changedAction = await mutatePdf(preserved.bytes, (doc) => {
      const annots = doc.getPage(0).node.Annots()
      const annotation = doc.context.lookup(annots.get(0))
      const action = doc.context.lookup(annotation.get(PDFName.of('A')))
      action.set(PDFName.of('S'), PDFName.of('GoTo'))
    })
    const changedUri = await mutatePdf(preserved.bytes, (doc) => {
      const annots = doc.getPage(0).node.Annots()
      const annotation = doc.context.lookup(annots.get(0))
      const action = doc.context.lookup(annotation.get(PDFName.of('A')))
      action.set(PDFName.of('URI'), PDFString.of('https://evil.example/changed'))
    })
    const changedDestination = await mutatePdf(preserved.bytes, (doc) => {
      const page = doc.getPage(0)
      const annots = page.node.Annots()
      const annotation = doc.context.lookup(annots.get(1))
      annotation.set(
        PDFName.of('Dest'),
        doc.context.obj([page.ref, PDFName.of('XYZ'), 12, 180, null])
      )
    })

    for (const candidateBytes of [
      changedSubtype,
      changedRect,
      changedAction,
      changedUri,
      changedDestination
    ]) {
      const candidate = await validatePageCandidate({
        pageId: fixture.entry.id,
        entry: fixture.entry,
        segments: fixture.segments,
        response,
        candidateBytes,
        diagnostics: {
          minimumScale: 1,
          fallbackSegments: [],
          unresolvedSegments: []
        }
      })
      assert.ok(
        candidate.issues.some(
          (issue) =>
            issue.severity === 'blocking' &&
            issue.code === 'page-geometry' &&
            /annotation/i.test(issue.message)
        ),
        JSON.stringify(candidate.issues)
      )
      assert.equal(await isCandidateEligible(candidate), false)
    }
  } finally {
    await disposeFixture(fixture)
  }
})

test('blocks secondary actions, additional actions, and every action payload change', async () => {
  const fixture = await pageFixture('link-annotation', 'link-action-payloads', 1)
  try {
    const response = responseFor(fixture.segments)
    const preserved = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response
    })
    const mutations = [
      [
        'Next',
        (doc, annotation, action) =>
          action.set(
            PDFName.of('Next'),
            doc.context.obj({
              S: 'JavaScript',
              JS: PDFString.of("app.alert('secondary')")
            })
          )
      ],
      ['JS', (_doc, _annotation, action) => action.set(PDFName.of('JS'), PDFString.of('changed'))],
      ['F', (_doc, _annotation, action) => action.set(PDFName.of('F'), PDFString.of('other.pdf'))],
      ['FS', (_doc, _annotation, action) => action.set(PDFName.of('FS'), PDFName.of('URL'))],
      [
        'Fields',
        (doc, _annotation, action) =>
          action.set(PDFName.of('Fields'), doc.context.obj([PDFString.of('customer')]))
      ],
      ['Flags', (doc, _annotation, action) => action.set(PDFName.of('Flags'), doc.context.obj(4))],
      [
        'AA',
        (doc, annotation) =>
          annotation.set(
            PDFName.of('AA'),
            doc.context.obj({
              E: doc.context.obj({
                S: 'JavaScript',
                JS: PDFString.of("app.alert('additional')")
              })
            })
          )
      ]
    ]

    for (const [label, mutate] of mutations) {
      const changed = await mutatePdf(preserved.bytes, (doc) => {
        const annots = doc.getPage(0).node.Annots()
        const annotation = doc.context.lookup(annots.get(0))
        const action = doc.context.lookup(annotation.get(PDFName.of('A')))
        mutate(doc, annotation, action)
      })
      const candidate = await validatePageCandidate({
        pageId: fixture.entry.id,
        entry: fixture.entry,
        segments: fixture.segments,
        response,
        candidateBytes: changed,
        diagnostics: {
          minimumScale: 1,
          fallbackSegments: [],
          unresolvedSegments: []
        }
      })
      assert.ok(
        candidate.issues.some(
          (issue) =>
            issue.severity === 'blocking' &&
            issue.code === 'page-geometry' &&
            /annotation/i.test(issue.message)
        ),
        `${label}: ${JSON.stringify(candidate.issues)}`
      )
      assert.equal(await isCandidateEligible(candidate), false, label)
    }
  } finally {
    await disposeFixture(fixture)
  }
})

test('blocks non-Link annotation content and page-association changes', async () => {
  const fixture = await pageFixture('text-annotation')
  try {
    const response = responseFor(fixture.segments)
    const preserved = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response
    })
    assert.equal(await isCandidateEligible(preserved), true, JSON.stringify(preserved.issues))

    const mutations = [
      [
        'Contents',
        (_doc, annotation) => annotation.set(PDFName.of('Contents'), PDFString.of('Changed note'))
      ],
      ['P', (_doc, annotation) => annotation.delete(PDFName.of('P'))]
    ]
    for (const [label, mutate] of mutations) {
      const changed = await mutatePdf(preserved.bytes, (doc) => {
        const annots = doc.getPage(0).node.Annots()
        const annotation = doc.context.lookup(annots.get(0))
        mutate(doc, annotation)
      })
      const candidate = await validatePageCandidate({
        pageId: fixture.entry.id,
        entry: fixture.entry,
        segments: fixture.segments,
        response,
        candidateBytes: changed,
        diagnostics: {
          minimumScale: 1,
          fallbackSegments: [],
          unresolvedSegments: []
        }
      })
      assert.ok(
        candidate.issues.some(
          (issue) =>
            issue.severity === 'blocking' &&
            issue.code === 'page-geometry' &&
            /annotation/i.test(issue.message)
        ),
        `${label}: ${JSON.stringify(candidate.issues)}`
      )
      assert.equal(await isCandidateEligible(candidate), false, label)
    }
  } finally {
    await disposeFixture(fixture)
  }
})

test('keeps URI and self-destination links eligible through a real rewrite', async () => {
  const fixture = await pageFixture('link-annotation', 'link-annotation', 1)
  try {
    const candidate = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response: responseFor(fixture.segments, (segment) =>
        segment.text === 'Visit example' ? 'Visiter exemple' : 'Même page'
      )
    })

    assert.equal(await isCandidateEligible(candidate), true, JSON.stringify(candidate.issues))
    const loaded = await loadSource(candidate.bytes)
    try {
      const page = await loaded.source.pdf.getPage(1)
      const annotations = await page.getAnnotations()
      assert.equal(annotations.length, 2)
      assert.equal(annotations[0].subtype, 'Link')
      assert.equal(annotations[0].url, 'https://example.test/reference')
      assert.deepEqual(annotations[0].rect, [40, 96, 172, 122])
      assert.equal(annotations[1].subtype, 'Link')
      assert.ok(annotations[1].dest)
    } finally {
      await loaded.source.pdf.destroy()
    }
  } finally {
    await disposeFixture(fixture)
  }
})

test('keeps legacy and NameTree self destinations resolvable in a real candidate', async () => {
  const cases = [
    ['named-self-link-legacy', 'LegacyDestination'],
    ['named-self-link-nametree', 'TreeDestination']
  ]
  for (const [fixtureName, destinationName] of cases) {
    const fixture = await pageFixture(fixtureName, fixtureName, 1)
    try {
      const sourceDestination = await fixture.entry.source.pdf.getDestination(destinationName)
      assert.ok(sourceDestination, `${fixtureName}: source destination`)

      const candidate = await buildPageCandidate({
        pageId: fixture.entry.id,
        entry: fixture.entry,
        segments: fixture.segments,
        response: responseFor(fixture.segments)
      })
      assert.equal(
        await isCandidateEligible(candidate),
        true,
        `${fixtureName}: ${JSON.stringify(candidate.issues)}`
      )

      const loaded = await loadSource(candidate.bytes)
      try {
        const destination = await loaded.source.pdf.getDestination(destinationName)
        assert.ok(destination, `${fixtureName}: candidate destination`)
        assert.equal(await loaded.source.pdf.getPageIndex(destination[0]), 0, fixtureName)
      } finally {
        await loaded.source.pdf.destroy()
      }
    } finally {
      await disposeFixture(fixture)
    }
  }
})

test('keeps an internal destination eligible for document-level remapping', async () => {
  const fixture = await pageFixture('cross-page-link', 'cross-page-link', 1)
  try {
    const candidate = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response: responseFor(fixture.segments, () => 'Aller à la destination')
    })

    assert.equal(await isCandidateEligible(candidate), true, JSON.stringify(candidate.issues))
  } finally {
    await disposeFixture(fixture)
  }
})

test('annotation QA blocks forged lineage and changed raw cross-page destinations', async () => {
  const fixture = await pageFixture('cross-page-link', 'cross-page-link', 1)
  const response = responseFor(fixture.segments, () => 'Aller à la destination')
  try {
    const candidate = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response
    })
    assert.equal(await isCandidateEligible(candidate), true, JSON.stringify(candidate.issues))

    const mutations = [
      async (doc) => {
        const annotation = doc.context.lookup(doc.getPage(0).node.Annots().get(0))
        const provenance = doc.context.lookup(
          annotation.get(PDFName.of('PDFxDestinationProvenance'))
        )
        provenance.set(PDFName.of('SourceHash'), PDFHexString.fromText('f'.repeat(64)))
      },
      async (doc) => {
        const page = doc.getPage(0)
        const annotation = doc.context.lookup(page.node.Annots().get(0))
        annotation.set(PDFName.of('Dest'), doc.context.obj([page.ref, PDFName.of('Fit')]))
      },
      async (doc) => {
        const page = doc.getPage(0)
        const annotation = doc.context.lookup(page.node.Annots().get(0))
        const detachedPage = doc.context.register(
          doc.context.obj({
            Type: 'Page',
            MediaBox: [0, 0, 1, 1]
          })
        )
        annotation.set(PDFName.of('Dest'), doc.context.obj([detachedPage, PDFName.of('Fit')]))
      },
      async (doc) => {
        const annotation = doc.context.lookup(doc.getPage(0).node.Annots().get(0))
        const destination = doc.context.lookup(annotation.get(PDFName.of('Dest')))
        assert.ok(destination instanceof PDFArray)
        const target = destination.get(0)
        assert.ok(target instanceof PDFRef)
        doc.context.assign(
          target,
          doc.context.obj({
            Type: 'Page',
            MediaBox: [0, 0, 1, 1]
          })
        )
      }
    ]

    for (const mutate of mutations) {
      const altered = await mutatePdf(candidate.bytes, mutate)
      const validation = await validatePageCandidate({
        pageId: fixture.entry.id,
        entry: fixture.entry,
        segments: fixture.segments,
        response,
        candidateBytes: altered,
        diagnostics: {
          minimumScale: 1,
          fallbackSegments: [],
          unresolvedSegments: []
        }
      })
      assert.equal(await isCandidateEligible(validation), false)
      assert.ok(
        validation.issues.some(
          (issue) =>
            issue.severity === 'blocking' &&
            issue.code === 'page-geometry' &&
            /annotation/i.test(issue.message)
        ),
        JSON.stringify(validation.issues)
      )
    }
  } finally {
    await disposeFixture(fixture)
  }
})

test('private navigation markers cannot redirect an ordinary inter-page link', async () => {
  const original = await PDFDocument.load(await buildTranslationFixture('cross-page-link'))
  original.addPage([420, 180])
  const forgedSourceHash = 'f'.repeat(64)
  const pages = original.getPages()
  for (const [pageIndex, page] of pages.entries()) {
    page.node.set(
      PDFName.of('PDFxPageProvenance'),
      original.context.obj({
        SourceHash: PDFHexString.fromText(forgedSourceHash),
        PageIndex: pageIndex
      })
    )
  }
  const annotation = original.context.lookup(pages[1].node.Annots().get(0))
  annotation.set(
    PDFName.of('PDFxDestinationProvenance'),
    original.context.obj({
      SourceHash: PDFHexString.fromText(forgedSourceHash),
      PageIndex: 2,
      Tail: PDFHexString.fromText(JSON.stringify([{ name: 'Fit' }]))
    })
  )
  const bytes = Uint8Array.from(await original.save())

  const exported = await loadSource(await buildPdf(sourceExportPages(bytes, 3, 'forged-source')))
  try {
    const linkPage = await exported.source.pdf.getPage(2)
    const [exportedAnnotation] = await linkPage.getAnnotations()
    const destination = await resolvedAnnotationDestination(exported.source.pdf, exportedAnnotation)
    assert.ok(destination)
    assert.equal(await exported.source.pdf.getPageIndex(destination[0]), 0)
  } finally {
    await exported.source.pdf.destroy()
  }
})

test('ordinary PDF and PDFX builds remap inter-page links to exported page refs', async () => {
  const bytes = Uint8Array.from(await buildTranslationFixture('cross-page-link'))
  const builders = [
    ['PDF', (pages) => buildPdf(pages)],
    ['PDFX', (pages) => buildPdfx([{ name: 'Document', pages }], 'Navigation')]
  ]

  for (const [label, build] of builders) {
    const exportedBytes = await build(
      sourceExportPages(bytes, 2, `ordinary-${label.toLowerCase()}`)
    )
    const output = await PDFDocument.load(exportedBytes)
    const annotation = output.context.lookup(output.getPage(1).node.Annots().get(0))
    const destination = output.context.lookup(annotation.get(PDFName.of('Dest')))
    assert.ok(destination instanceof PDFArray, `${label}: destination array`)
    const target = destination.get(0)
    assert.ok(target instanceof PDFRef, `${label}: destination page ref`)
    assert.equal(
      target.toString(),
      output.getPage(0).ref.toString(),
      `${label}: destination must reference the exported page-tree node`
    )

    const exported = await loadSource(exportedBytes)
    try {
      const linkPage = await exported.source.pdf.getPage(2)
      const [pdfjsAnnotation] = await linkPage.getAnnotations()
      const pdfjsDestination = await resolvedAnnotationDestination(
        exported.source.pdf,
        pdfjsAnnotation
      )
      assert.ok(pdfjsDestination, `${label}: destination`)
      assert.equal(
        await exported.source.pdf.getPageIndex(pdfjsDestination[0]),
        0,
        `${label}: page target`
      )
    } finally {
      await exported.source.pdf.destroy()
    }

    const serialized = Buffer.from(exportedBytes).toString('latin1')
    assert.equal(serialized.includes('/PDFxPageProvenance'), false, label)
    assert.equal(serialized.includes('/PDFxDestinationProvenance'), false, label)

    const reexportedBytes = await buildPdf(
      sourceExportPages(exportedBytes, 2, `reexported-${label.toLowerCase()}`)
    )
    const reexported = await PDFDocument.load(reexportedBytes)
    const reexportedAnnotation = reexported.context.lookup(
      reexported.getPage(1).node.Annots().get(0)
    )
    const reexportedDestination = reexported.context.lookup(
      reexportedAnnotation.get(PDFName.of('Dest'))
    )
    assert.ok(reexportedDestination instanceof PDFArray, `${label}: re-export destination`)
    assert.equal(
      reexportedDestination.get(0).toString(),
      reexported.getPage(0).ref.toString(),
      `${label}: re-export target`
    )
  }
})

test('final documents preserve legacy and NameTree named-destination registries', async () => {
  const cases = [
    ['named-cross-page-link-legacy', 'LegacyDestination', 'UnreferencedLegacy', 'legacy'],
    ['named-cross-page-link-nametree', 'TreeDestination', 'UnreferencedTree', 'nametree']
  ]

  for (const [fixtureName, destinationName, unreferencedName, registry] of cases) {
    const source = await PDFDocument.load(await buildTranslationFixture(fixtureName))
    const unreferencedDestination = source.context.obj([source.getPage(0).ref, PDFName.of('Fit')])
    if (registry === 'legacy') {
      const destinations = source.context.lookup(source.catalog.get(PDFName.of('Dests')))
      destinations.set(PDFName.of(unreferencedName), unreferencedDestination)
    } else {
      const names = source.context.lookup(source.catalog.get(PDFName.of('Names')))
      const destinations = source.context.lookup(names.get(PDFName.of('Dests')))
      const values = source.context.lookup(destinations.get(PDFName.of('Names')))
      values.push(PDFString.of(unreferencedName))
      values.push(unreferencedDestination)
    }
    await source.attach(new TextEncoder().encode(`attachment:${fixtureName}`), 'existing.txt', {
      mimeType: 'text/plain'
    })
    const bytes = Uint8Array.from(await source.save())
    const exportedBytes = await buildPdf(sourceExportPages(bytes, 2, fixtureName))
    const exported = await loadSource(exportedBytes)
    try {
      const destination = await exported.source.pdf.getDestination(destinationName)
      assert.ok(destination, `${fixtureName}: named destination`)
      assert.equal(await exported.source.pdf.getPageIndex(destination[0]), 0, fixtureName)
      const unreferenced = await exported.source.pdf.getDestination(unreferencedName)
      assert.ok(unreferenced, `${fixtureName}: unreferenced named destination`)
      assert.equal(await exported.source.pdf.getPageIndex(unreferenced[0]), 0, fixtureName)
      const attachments = await exported.source.pdf.getAttachments()
      assert.ok(attachments?.['existing.txt'], `${fixtureName}: existing attachment`)
    } finally {
      await exported.source.pdf.destroy()
    }

    const output = await PDFDocument.load(exportedBytes)
    const outputNames = output.context.lookup(output.catalog.get(PDFName.of('Names')))
    assert.ok(outputNames instanceof PDFDict, `${fixtureName}: catalog Names`)
    assert.ok(
      output.context.lookup(outputNames.get(PDFName.of('EmbeddedFiles'))) instanceof PDFDict,
      `${fixtureName}: existing EmbeddedFiles`
    )
    if (registry === 'legacy') {
      assert.ok(
        output.context.lookup(output.catalog.get(PDFName.of('Dests'))) instanceof PDFDict,
        `${fixtureName}: legacy Dests`
      )
    } else {
      const names = output.context.lookup(output.catalog.get(PDFName.of('Names')))
      assert.ok(names instanceof PDFDict, `${fixtureName}: Names`)
      assert.ok(
        output.context.lookup(names.get(PDFName.of('Dests'))) instanceof PDFDict,
        `${fixtureName}: Names/Dests`
      )
    }

    const pdfxBytes = await buildPdfx(
      [{ name: 'Navigation', pages: sourceExportPages(bytes, 2, `${fixtureName}-pdfx`) }],
      fixtureName
    )
    const pdfx = await PDFDocument.load(pdfxBytes)
    const names = pdfx.context.lookup(pdfx.catalog.get(PDFName.of('Names')))
    assert.ok(names instanceof PDFDict, `${fixtureName}: PDFX Names`)
    if (registry === 'legacy') {
      assert.ok(
        pdfx.context.lookup(pdfx.catalog.get(PDFName.of('Dests'))) instanceof PDFDict,
        `${fixtureName}: PDFX legacy destinations`
      )
    } else {
      assert.ok(
        pdfx.context.lookup(names.get(PDFName.of('Dests'))) instanceof PDFDict,
        `${fixtureName}: PDFX named destinations`
      )
    }
    assert.ok(
      pdfx.context.lookup(names.get(PDFName.of('EmbeddedFiles'))) instanceof PDFDict,
      `${fixtureName}: PDFX manifest attachment`
    )
    const loadedPdfx = await loadSource(pdfxBytes)
    try {
      const attachments = await loadedPdfx.source.pdf.getAttachments()
      assert.deepEqual(Object.keys(attachments ?? {}).sort(), [
        'existing.txt',
        'pdfx-manifest.json'
      ])
    } finally {
      await loadedPdfx.source.pdf.destroy()
    }
  }
})

test('PDFX export blocks a source attachment that uses the reserved manifest name', async () => {
  const source = await PDFDocument.create()
  source.addPage([120, 120])
  await source.attach(
    new TextEncoder().encode('user-owned existing manifest name'),
    'pdfx-manifest.json',
    { mimeType: 'application/json' }
  )
  const bytes = Uint8Array.from(await source.save())

  await assert.rejects(
    buildPdfx(
      [{ name: 'Reserved manifest collision', pages: sourceExportPages(bytes, 1) }],
      'Reserved manifest collision'
    ),
    /pdfx-manifest\.json.*conflict/i
  )

  const aliased = await PDFDocument.load(bytes)
  const names = aliased.context.lookup(aliased.catalog.get(PDFName.of('Names')))
  const embeddedFiles = aliased.context.lookup(names.get(PDFName.of('EmbeddedFiles')))
  const entries = aliased.context.lookup(embeddedFiles.get(PDFName.of('Names')))
  entries.set(0, PDFString.of('alias-entry'))
  const aliasedBytes = Uint8Array.from(await aliased.save())
  await assert.rejects(
    buildPdfx(
      [{ name: 'Aliased manifest collision', pages: sourceExportPages(aliasedBytes, 1) }],
      'Aliased manifest collision'
    ),
    /pdfx-manifest\.json.*conflict/i
  )
})

test('PDFX export replaces a verified manifest from an earlier PDFX generation', async () => {
  const source = await PDFDocument.create()
  source.addPage([120, 120])
  const sourceBytes = Uint8Array.from(await source.save())
  const firstPdfx = await buildPdfx(
    [{ name: 'First document', pages: sourceExportPages(sourceBytes, 1, 'first-pdfx') }],
    'First collection'
  )
  const secondPdfx = await buildPdfx(
    [{ name: 'Second document', pages: sourceExportPages(firstPdfx, 1, 'second-pdfx') }],
    'Second collection'
  )

  const loaded = await loadSource(secondPdfx)
  try {
    const attachments = await loaded.source.pdf.getAttachments()
    assert.deepEqual(Object.keys(attachments ?? {}), ['pdfx-manifest.json'])
    const manifest = JSON.parse(new TextDecoder().decode(attachments['pdfx-manifest.json'].content))
    assert.equal(manifest.title, 'Second collection')
    assert.deepEqual(manifest.documents, [{ name: 'Second document', pages: 1 }])
  } finally {
    await loaded.source.pdf.destroy()
  }

  const plainPdf = await buildPdf(sourceExportPages(firstPdfx, 1, 'pdfx-to-plain-pdf'))
  const loadedPlainPdf = await loadSource(plainPdf)
  try {
    const attachments = await loadedPlainPdf.source.pdf.getAttachments()
    assert.equal(attachments?.['pdfx-manifest.json'], undefined)
  } finally {
    await loadedPlainPdf.source.pdf.destroy()
  }
})

test('document-level JavaScript name trees are not propagated to PDF or PDFX exports', async () => {
  const source = await PDFDocument.create()
  source.addPage([120, 120])
  source.catalog.set(
    PDFName.of('Names'),
    source.context.obj({
      JavaScript: {
        Names: [
          PDFString.of('startup'),
          {
            S: 'JavaScript',
            JS: PDFString.of('app.alert("not exported")')
          }
        ]
      }
    })
  )
  const bytes = Uint8Array.from(await source.save())
  const exports = [
    await buildPdf(sourceExportPages(bytes, 1, 'javascript-pdf')),
    await buildPdfx(
      [{ name: 'JavaScript source', pages: sourceExportPages(bytes, 1, 'javascript-pdfx') }],
      'JavaScript source'
    )
  ]

  for (const exportedBytes of exports) {
    const exported = await PDFDocument.load(exportedBytes)
    const names = exported.context.lookup(exported.catalog.get(PDFName.of('Names')))
    assert.equal(
      names instanceof PDFDict && names.has(PDFName.of('JavaScript')),
      false,
      'active JavaScript NameTree must not be propagated'
    )
  }
})

test('conflicting named destinations fail closed during document assembly', async () => {
  const sources = []
  for (let index = 0; index < 2; index++) {
    const doc = await PDFDocument.create()
    const page = doc.addPage([120 + index, 120])
    doc.catalog.set(
      PDFName.of('Dests'),
      doc.context.obj({
        SharedDestination: doc.context.obj([page.ref, PDFName.of('Fit')])
      })
    )
    sources.push(Uint8Array.from(await doc.save()))
  }

  await assert.rejects(
    buildPdf(
      sources.map((bytes, index) => ({
        kind: 'source',
        bytes,
        sourceKey: `conflicting-destination-${index}`,
        pageIndex: 0
      }))
    ),
    /named destination.*conflicting/i
  )
})

test('annotation QA rejects a detached fake Page even when it lists the current annotation', async () => {
  const fixture = await pageFixture('text-annotation')
  const response = responseFor(fixture.segments)
  try {
    const preserved = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response
    })
    const preservedDocument = await PDFDocument.load(preserved.bytes)
    const preservedPage = preservedDocument.getPage(0)
    const preservedAnnotation = preservedDocument.context.lookup(preservedPage.node.Annots().get(0))
    const preservedAssociation = preservedAnnotation.get(PDFName.of('P'))
    assert.ok(preservedAssociation instanceof PDFRef)
    assert.equal(preservedAssociation.toString(), preservedPage.ref.toString())

    const forged = await mutatePdf(preserved.bytes, (doc) => {
      const annotationRef = doc.getPage(0).node.Annots().get(0)
      const annotation = doc.context.lookup(annotationRef)
      const fakePage = doc.context.register(
        doc.context.obj({
          Type: 'Page',
          MediaBox: [0, 0, 1, 1],
          Annots: [annotationRef]
        })
      )
      annotation.set(PDFName.of('P'), fakePage)
    })

    const candidate = await validatePageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response,
      candidateBytes: forged,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })
    assert.ok(
      candidate.issues.some(
        (issue) =>
          issue.severity === 'blocking' &&
          issue.code === 'page-geometry' &&
          /annotation/i.test(issue.message)
      ),
      JSON.stringify(candidate.issues)
    )
    assert.equal(await isCandidateEligible(candidate), false)
  } finally {
    await disposeFixture(fixture)
  }
})

test('redaction fails closed before raster fallback can remove interactive navigation', async () => {
  const fixture = await pageFixture('text-annotation')
  try {
    await assert.rejects(
      prepareExportPage(fixture.entry, [
        {
          id: 'interactive-redaction',
          kind: 'redact',
          color: 'black',
          rects: [{ x: 0, y: 0, w: 1, h: 1 }]
        }
      ]),
      /raster fallback.*interactive/i
    )
  } finally {
    await disposeFixture(fixture)
  }
})

test('page-level additional GoTo actions survive QA and remap to exported pages', async () => {
  const { doc, font, page } = await documentWithFixtureFont([360, 160])
  page.drawText('Page action source', { x: 24, y: 90, size: 18, font })
  const targetPage = doc.addPage([360, 160])
  targetPage.drawText('Page action target', { x: 24, y: 90, size: 18, font })
  page.node.set(
    PDFName.of('AA'),
    doc.context.obj({
      O: {
        S: 'GoTo',
        D: [targetPage.ref, 'Fit']
      }
    })
  )
  const bytes = Uint8Array.from(await doc.save())
  const { source, sizes } = await loadSource(bytes)
  const [entry] = pagesFromSource(source, sizes, [0])
  const segments = await extractPageSegments(entry)
  const response = responseFor(segments)

  try {
    const candidate = await buildPageCandidate({
      pageId: entry.id,
      entry,
      segments,
      response
    })
    assert.equal(await isCandidateEligible(candidate), true, JSON.stringify(candidate.issues))

    const candidateDocument = await PDFDocument.load(candidate.bytes)
    const candidatePage = candidateDocument.getPage(0)
    const candidateActions = candidateDocument.context.lookup(
      candidatePage.node.get(PDFName.of('AA'))
    )
    const openAction = candidateDocument.context.lookup(candidateActions.get(PDFName.of('O')))
    assert.ok(
      candidateDocument.context.lookup(
        openAction.get(PDFName.of('PDFxDestinationProvenance'))
      ) instanceof PDFDict,
      'page action destination provenance'
    )

    const changed = await mutatePdf(candidate.bytes, (changedDocument) => {
      const changedPage = changedDocument.getPage(0)
      const actions = changedDocument.context.lookup(changedPage.node.get(PDFName.of('AA')))
      const action = changedDocument.context.lookup(actions.get(PDFName.of('O')))
      action.set(PDFName.of('D'), changedDocument.context.obj([changedPage.ref, PDFName.of('Fit')]))
    })
    const validation = await validatePageCandidate({
      pageId: entry.id,
      entry,
      segments,
      response,
      candidateBytes: changed,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })
    assert.equal(await isCandidateEligible(validation), false)
    assert.ok(
      validation.issues.some(
        (issue) =>
          issue.severity === 'blocking' &&
          issue.code === 'page-geometry' &&
          /annotation|page action/i.test(issue.message)
      ),
      JSON.stringify(validation.issues)
    )

    const exportedBytes = await buildPdf([
      {
        kind: 'source',
        bytes: candidate.bytes,
        sourceKey: 'page-aa-candidate',
        pageIndex: 0,
        navigationTrusted: true
      },
      {
        kind: 'source',
        bytes,
        sourceKey: 'page-aa-target',
        pageIndex: 1
      }
    ])
    const exported = await PDFDocument.load(exportedBytes)
    const exportedActions = exported.context.lookup(exported.getPage(0).node.get(PDFName.of('AA')))
    const exportedOpenAction = exported.context.lookup(exportedActions.get(PDFName.of('O')))
    const destination = exported.context.lookup(exportedOpenAction.get(PDFName.of('D')))
    assert.ok(destination instanceof PDFArray)
    assert.equal(destination.get(0).toString(), exported.getPage(1).ref.toString())
    assert.equal(
      Buffer.from(exportedBytes).toString('latin1').includes('/PDFxDestinationProvenance'),
      false
    )
  } finally {
    await source.pdf.destroy()
  }
})

test('remaps direct and named inter-page destinations in the final multi-page PDF', async () => {
  for (const fixtureName of [
    'cross-page-link',
    'named-cross-page-link-legacy',
    'named-cross-page-link-nametree'
  ]) {
    const bytes = Uint8Array.from(await buildTranslationFixture(fixtureName))
    const { source, sizes } = await loadSource(bytes)
    const entries = pagesFromSource(source, sizes, [0, 1])
    const candidates = []
    try {
      for (const entry of entries) {
        const segments = await extractPageSegments(entry)
        const candidate = await buildPageCandidate({
          pageId: entry.id,
          entry,
          segments,
          response: responseFor(segments)
        })
        assert.equal(
          await isCandidateEligible(candidate),
          true,
          `${fixtureName} page ${entry.pageIndex}: ${JSON.stringify(candidate.issues)}`
        )
        candidates.push(candidate)
      }

      const exportedBytes = await buildPdf(
        candidates.map((candidate) => ({
          kind: 'source',
          bytes: candidate.bytes,
          sourceKey: candidate.hash,
          pageIndex: 0,
          navigationTrusted: true
        }))
      )
      const exported = await loadSource(exportedBytes)
      try {
        const linkPage = await exported.source.pdf.getPage(2)
        const [annotation] = await linkPage.getAnnotations()
        const destination = await resolvedAnnotationDestination(exported.source.pdf, annotation)
        assert.ok(destination, `${fixtureName}: final destination`)
        assert.equal(
          await exported.source.pdf.getPageIndex(destination[0]),
          0,
          `${fixtureName}: final page target`
        )
      } finally {
        await exported.source.pdf.destroy()
      }
    } finally {
      await source.pdf.destroy()
    }
  }
})

test('a trusted translated source preserves navigation through a second translation pass', async () => {
  const originalBytes = Uint8Array.from(await buildTranslationFixture('cross-page-link'))
  const original = await loadSource(originalBytes)
  const originalEntries = pagesFromSource(original.source, original.sizes, [0, 1])
  const firstPass = []
  const trustedSources = []
  try {
    for (const entry of originalEntries) {
      const segments = await extractPageSegments(entry)
      firstPass.push(
        await buildPageCandidate({
          pageId: entry.id,
          entry,
          segments,
          response: responseFor(segments)
        })
      )
    }
    for (const candidate of firstPass) {
      const trusted = await loadSource(candidate.bytes, { navigationTrusted: true })
      trustedSources.push(trusted.source)
    }

    const secondPass = []
    for (const trusted of trustedSources) {
      const [entry] = pagesFromSource(trusted, [{ width: 420, height: 180 }], [0])
      const segments = await extractPageSegments(entry)
      const candidate = await buildPageCandidate({
        pageId: entry.id,
        entry,
        segments,
        response: responseFor(segments)
      })
      assert.equal(await isCandidateEligible(candidate), true, JSON.stringify(candidate.issues))
      secondPass.push(candidate)
    }

    const exportedBytes = await buildPdf(
      secondPass.map((candidate) => ({
        kind: 'source',
        bytes: candidate.bytes,
        sourceKey: candidate.hash,
        pageIndex: 0,
        navigationTrusted: true
      }))
    )
    const exported = await loadSource(exportedBytes)
    try {
      const linkPage = await exported.source.pdf.getPage(2)
      const [annotation] = await linkPage.getAnnotations()
      const destination = await resolvedAnnotationDestination(exported.source.pdf, annotation)
      assert.ok(destination)
      assert.equal(await exported.source.pdf.getPageIndex(destination[0]), 0)
    } finally {
      await exported.source.pdf.destroy()
    }
    const serialized = Buffer.from(exportedBytes).toString('latin1')
    assert.equal(serialized.includes('/PDFxPageProvenance'), false)
    assert.equal(serialized.includes('/PDFxDestinationProvenance'), false)
  } finally {
    await original.source.pdf.destroy()
    await Promise.all(trustedSources.map((source) => source.pdf.destroy()))
  }
})

test('fails closed when an exported destination target is absent or ambiguous', async () => {
  const bytes = Uint8Array.from(await buildTranslationFixture('cross-page-link'))
  const { source, sizes } = await loadSource(bytes)
  const entries = pagesFromSource(source, sizes, [0, 1])
  try {
    const candidates = []
    for (const entry of entries) {
      const segments = await extractPageSegments(entry)
      candidates.push(
        await buildPageCandidate({
          pageId: entry.id,
          entry,
          segments,
          response: responseFor(segments)
        })
      )
    }
    const exportPage = (candidate) => ({
      kind: 'source',
      bytes: candidate.bytes,
      sourceKey: candidate.hash,
      pageIndex: 0,
      navigationTrusted: true
    })

    await assert.rejects(buildPdf([exportPage(candidates[1])]), /destination target.*missing/i)
    await assert.rejects(
      buildPdf([exportPage(candidates[0]), exportPage(candidates[0]), exportPage(candidates[1])]),
      /destination target.*ambiguous/i
    )
  } finally {
    await source.pdf.destroy()
  }
})

test('blocks swapped replacement texts that only match elsewhere on the same page', async () => {
  const fixture = await pageFixture('superscript-citation')
  try {
    assert.equal(fixture.segments.length, 2)
    const response = responseFor(
      fixture.segments,
      (segment) => fixture.segments.find((other) => other.index !== segment.index).text
    )
    const candidate = await validatePageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response,
      candidateBytes: fixture.bytes,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })

    assert.ok(blockingCodes(candidate).includes('font-fit'))
    assert.equal(await isCandidateEligible(candidate), false)
  } finally {
    await disposeFixture(fixture)
  }
})

test('blocks a stale targeted region even when the expected text exists in another region', async () => {
  const sourceFixture = await documentWithFixtureFont([420, 220])
  sourceFixture.page.drawText('Target source', {
    x: 42,
    y: 150,
    size: 18,
    font: sourceFixture.font
  })
  sourceFixture.page.drawText('Desired output', {
    x: 42,
    y: 50,
    size: 18,
    font: sourceFixture.font
  })
  const sourceBytes = Uint8Array.from(await sourceFixture.doc.save())
  const { source, sizes } = await loadSource(sourceBytes)
  const [entry] = pagesFromSource(source, sizes, [0])
  const segments = await extractPageSegments(entry)
  try {
    assert.equal(segments.length, 2)
    const candidate = await validatePageCandidate({
      pageId: 'same-text-elsewhere',
      entry,
      segments,
      response: responseFor(segments, (segment) =>
        segment.text === 'Target source' ? 'Desired output' : segment.text
      ),
      candidateBytes: sourceBytes,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })

    assert.ok(blockingCodes(candidate).includes('font-fit'))
    assert.equal(await isCandidateEligible(candidate), false)
  } finally {
    await source.pdf.destroy()
  }
})

test('accepts a real multi-line reflow whose text moves within the original local lane', async () => {
  const sourceFixture = await documentWithFixtureFont([420, 220])
  sourceFixture.page.drawText('Short first line', {
    x: 42,
    y: 145,
    size: 16,
    font: sourceFixture.font
  })
  sourceFixture.page.drawText('Short second line', {
    x: 42,
    y: 120,
    size: 16,
    font: sourceFixture.font
  })
  const sourceBytes = Uint8Array.from(await sourceFixture.doc.save())
  const { source, sizes } = await loadSource(sourceBytes)
  const [entry] = pagesFromSource(source, sizes, [0])
  const segments = await extractPageSegments(entry)
  try {
    assert.equal(segments.length, 2)
    assert.equal(segments[0].block, segments[1].block)
    const candidate = await buildPageCandidate({
      pageId: 'real-multi-line-reflow',
      entry,
      segments,
      response: responseFor(segments, (segment) =>
        segment.index === segments[0].index ? 'Première ligne traduite' : 'seconde ligne'
      )
    })

    assert.equal(await isCandidateEligible(candidate), true, JSON.stringify(candidate.issues))
    assert.equal(blockingCodes(candidate).includes('font-fit'), false)
  } finally {
    await source.pdf.destroy()
  }
})

test('blocks changed page boxes and rotations after reloading candidate bytes', async () => {
  const fixture = await pageFixture('second-pass-editability')
  try {
    const response = responseFor(fixture.segments)
    for (const candidateBytes of [
      await mutatePdf(fixture.bytes, (doc) => doc.getPage(0).setSize(420, 160)),
      await mutatePdf(fixture.bytes, (doc) => doc.getPage(0).setRotation(degrees(90)))
    ]) {
      const candidate = await validatePageCandidate({
        pageId: fixture.entry.id,
        entry: fixture.entry,
        segments: fixture.segments,
        response,
        candidateBytes,
        diagnostics: {
          minimumScale: 1,
          fallbackSegments: [],
          unresolvedSegments: []
        }
      })
      assert.ok(blockingCodes(candidate).includes('page-geometry'))
      assert.equal(await isCandidateEligible(candidate), false)
    }
  } finally {
    await disposeFixture(fixture)
  }
})

test('blocks every effective page box change even when the visible CropBox is unchanged', async () => {
  const sourceFixture = await documentWithFixtureFont([400, 200])
  sourceFixture.page.setMediaBox(0, 0, 400, 200)
  sourceFixture.page.setCropBox(10, 10, 360, 160)
  sourceFixture.page.setBleedBox(12, 12, 356, 156)
  sourceFixture.page.setTrimBox(14, 14, 352, 152)
  sourceFixture.page.setArtBox(16, 16, 348, 148)
  sourceFixture.page.drawText('Stable geometry', {
    x: 42,
    y: 90,
    size: 18,
    font: sourceFixture.font
  })
  const sourceBytes = Uint8Array.from(await sourceFixture.doc.save())
  const { source, sizes } = await loadSource(sourceBytes)
  const [entry] = pagesFromSource(source, sizes, [0])
  const segments = await extractPageSegments(entry)
  const mutations = [
    ['MediaBox', (page) => page.setMediaBox(0, 0, 420, 200)],
    ['CropBox', (page) => page.setCropBox(11, 10, 360, 160)],
    ['BleedBox', (page) => page.setBleedBox(13, 12, 356, 156)],
    ['TrimBox', (page) => page.setTrimBox(15, 14, 352, 152)],
    ['ArtBox', (page) => page.setArtBox(17, 16, 348, 148)]
  ]
  try {
    for (const [name, mutate] of mutations) {
      const candidateBytes = await mutatePdf(sourceBytes, (doc) => mutate(doc.getPage(0)))
      const candidate = await validatePageCandidate({
        pageId: `changed-${name}`,
        entry,
        segments,
        response: responseFor(segments),
        candidateBytes,
        diagnostics: {
          minimumScale: 1,
          fallbackSegments: [],
          unresolvedSegments: []
        }
      })
      assert.ok(
        blockingCodes(candidate).includes('page-geometry'),
        `${name} must be a blocking geometry change`
      )
      assert.equal(await isCandidateEligible(candidate), false)
    }
  } finally {
    await source.pdf.destroy()
  }
})

test('blocks protected-token multiplicity and unreadable replacement output', async () => {
  const fixture = await pageFixture('accent-fallback')
  try {
    const sourceFixture = await documentWithFixtureFont()
    sourceFixture.page.drawText('Dose 5, 5 and ID ABC_9', {
      x: 42,
      y: 82,
      size: 16,
      font: sourceFixture.font
    })
    const sourceBytes = Uint8Array.from(await sourceFixture.doc.save())
    const { source, sizes } = await loadSource(sourceBytes)
    const [entry] = pagesFromSource(source, sizes, [0])
    const segments = await extractPageSegments(entry)
    const response = responseFor(segments, () => 'Dose 5 et identifiant')
    const badDoc = await PDFDocument.create()
    badDoc.addPage([360, 160])
    const unreadableBytes = Uint8Array.from(await badDoc.save())

    const candidate = await validatePageCandidate({
      pageId: 'missing-output',
      entry,
      segments,
      response,
      candidateBytes: unreadableBytes,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })

    assert.ok(blockingCodes(candidate).includes('missing-token'))
    assert.ok(blockingCodes(candidate).includes('font-fit'))
    assert.equal(await isCandidateEligible(candidate), false)
    await source.pdf.destroy()
  } finally {
    await disposeFixture(fixture)
  }
})

test('blocks unresolved overflow diagnostics and accepts readable accent fallback', async () => {
  const fixture = await pageFixture('accent-fallback')
  try {
    const response = responseFor(fixture.segments, () => 'Débridement et sécurité')
    const readable = await buildPageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response
    })
    assert.equal(blockingCodes(readable).includes('font-fit'), false)

    const overflow = await validatePageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response,
      candidateBytes: readable.bytes,
      diagnostics: {
        minimumScale: 0.7,
        fallbackSegments: [fixture.segments[0].index],
        unresolvedSegments: [fixture.segments[0].index]
      }
    })
    assert.ok(blockingCodes(overflow).includes('font-fit'))
    assert.equal(await isCandidateEligible(overflow), false)
  } finally {
    await disposeFixture(fixture)
  }
})

test('blocks extracted replacement text whose glyphs render invisibly', async () => {
  const fixture = await pageFixture('accent-fallback')
  try {
    const invisible = await documentWithFixtureFont()
    const text = 'Débridement et sécurité'
    invisible.page.drawText(text, {
      x: 42,
      y: 88,
      size: 18,
      font: invisible.font,
      opacity: 0
    })
    const candidateBytes = Uint8Array.from(await invisible.doc.save())
    const invisibleSource = await loadSource(candidateBytes)
    const [invisibleEntry] = pagesFromSource(invisibleSource.source, invisibleSource.sizes, [0])
    assert.match(
      (await extractPageSegments(invisibleEntry)).map((segment) => segment.text).join(' '),
      /Débridement/
    )
    await invisibleSource.source.pdf.destroy()
    const candidate = await validatePageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response: responseFor(fixture.segments, () => text),
      candidateBytes,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })

    assert.ok(blockingCodes(candidate).includes('font-fit'))
    assert.equal(await isCandidateEligible(candidate), false)
  } finally {
    await disposeFixture(fixture)
  }
})

test('reports new rectangle intersections as warning-only', async () => {
  const fixture = await pageFixture('multi-run-reflow')
  try {
    const candidateFixture = await documentWithFixtureFont([500, 180])
    candidateFixture.page.drawText('Alpha', {
      x: 48,
      y: 110,
      size: 18,
      font: candidateFixture.font
    })
    candidateFixture.page.drawText('Beta', {
      x: 50,
      y: 110,
      size: 18,
      font: candidateFixture.font
    })
    const candidateBytes = Uint8Array.from(await candidateFixture.doc.save())
    const response = responseFor(fixture.segments, () => 'Alpha Beta')
    const candidate = await validatePageCandidate({
      pageId: fixture.entry.id,
      entry: fixture.entry,
      segments: fixture.segments,
      response,
      candidateBytes,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })

    assert.ok(candidate.issues.some((issue) => issue.code === 'possible-overlap'))
    assert.equal(
      candidate.issues.find((issue) => issue.code === 'possible-overlap').severity,
      'warning'
    )
  } finally {
    await disposeFixture(fixture)
  }
})

test('raster shadow warns for removed Form artwork and stays quiet for corrected output', async () => {
  const sourceBytes = Uint8Array.from(
    await buildFormArtworkFixture({ trailingPageSizedDecoration: true })
  )
  const { source, sizes } = await loadSource(sourceBytes)
  const [entry] = pagesFromSource(source, sizes, [0])
  const segments = await extractPageSegments(entry)
  try {
    const brokenFixture = await documentWithFixtureFont([200, 200])
    brokenFixture.page.drawText('public', {
      x: 30,
      y: 120,
      size: 20,
      font: brokenFixture.font
    })
    const brokenBytes = Uint8Array.from(await brokenFixture.doc.save())
    const corrected = await buildPageCandidate({
      pageId: 'form-artwork',
      entry,
      segments,
      response: responseFor(segments, () => 'public')
    })
    const correctedSource = await loadSource(corrected.bytes)
    const [correctedEntry] = pagesFromSource(correctedSource.source, correctedSource.sizes, [0])
    const correctedSegments = await extractPageSegments(correctedEntry)

    const brokenMetrics = await comparePageArtwork({
      sourceBytes,
      sourcePageIndex: 0,
      candidateBytes: brokenBytes,
      candidatePageIndex: 0,
      sourceTextRects: segments.map((segment) => segment.rect),
      candidateTextRects: [{ x: 0.1, y: 0.25, w: 0.45, h: 0.2 }]
    })
    const correctedMetrics = await comparePageArtwork({
      sourceBytes,
      sourcePageIndex: 0,
      candidateBytes: corrected.bytes,
      candidatePageIndex: 0,
      sourceTextRects: segments.map((segment) => segment.rect),
      candidateTextRects: correctedSegments.map((segment) => segment.rect)
    })

    assert.equal(brokenMetrics.warning, true)
    assert.ok(brokenMetrics.changedPixelRatio > correctedMetrics.changedPixelRatio)
    assert.equal(correctedMetrics.warning, false)
    assert.equal(
      corrected.issues.some((issue) => issue.code === 'possible-artwork-drift'),
      false
    )
    assert.equal(await isCandidateEligible(corrected), true)

    const brokenCandidate = await validatePageCandidate({
      pageId: 'form-artwork-broken',
      entry,
      segments,
      response: responseFor(segments, () => 'public'),
      candidateBytes: brokenBytes,
      diagnostics: {
        minimumScale: 1,
        fallbackSegments: [],
        unresolvedSegments: []
      }
    })
    assert.equal(
      brokenCandidate.issues.find((issue) => issue.code === 'possible-artwork-drift').severity,
      'warning'
    )
    assert.equal(
      await isCandidateEligible(brokenCandidate),
      true,
      JSON.stringify(brokenCandidate.issues)
    )
    await correctedSource.source.pdf.destroy()
  } finally {
    await source.pdf.destroy()
  }
})

test('preserves source colour artwork, citations, multi-run output, and second-pass editability', async () => {
  for (const name of [
    'source-colour',
    'superscript-citation',
    'multi-run-reflow',
    'second-pass-editability'
  ]) {
    const fixture = await pageFixture(name)
    try {
      const first = await buildPageCandidate({
        pageId: name,
        entry: fixture.entry,
        segments: fixture.segments,
        response: responseFor(fixture.segments, (segment) => {
          if (name === 'source-colour') return 'Teinte préservée'
          if (name === 'superscript-citation') {
            return segment.text === '5' ? '5' : 'réparties en 2 catégories'
          }
          if (name === 'multi-run-reflow') return 'Métrique principale secondaire'
          return segment.text.replace('Texte', 'Contenu')
        })
      })
      assert.equal(await isCandidateEligible(first), true, `${name} first pass`)
      assert.equal(
        first.issues.some((issue) => issue.code === 'possible-artwork-drift'),
        false,
        `${name} artwork`
      )

      if (name === 'source-colour') {
        const loaded = await loadSource(first.bytes)
        const [entry] = pagesFromSource(loaded.source, loaded.sizes, [0])
        const segments = await extractPageSegments(entry)
        const sourceColor = await measureRenderedInkColor(
          fixture.bytes,
          0,
          fixture.segments[0].rect
        )
        const candidateColor = await measureRenderedInkColor(first.bytes, 0, segments[0].rect)
        assert.ok(sourceColor)
        assert.ok(candidateColor)
        assert.ok(
          sourceColor.every((channel, index) => Math.abs(channel - candidateColor[index]) < 18)
        )
        await loaded.source.pdf.destroy()
      }

      if (name === 'second-pass-editability') {
        const loaded = await loadSource(first.bytes)
        const [entry] = pagesFromSource(loaded.source, loaded.sizes, [0])
        const segments = await extractPageSegments(entry)
        const second = await buildPageCandidate({
          pageId: `${name}-2`,
          entry,
          segments,
          response: responseFor(segments, (segment) => segment.text.replace('Contenu', 'Version'))
        })
        assert.equal(await isCandidateEligible(second), true)
        await loaded.source.pdf.destroy()
      }
    } finally {
      await disposeFixture(fixture)
    }
  }
})
