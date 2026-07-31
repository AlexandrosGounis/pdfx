import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas'
import { PDFDocument } from 'pdf-lib'
import { createServer } from 'vite'

let applyPageSourceBatchAtomically
let fillDocSources
let formValueMigrationsForPageSourceReplacements
let migrateFormValuesForSourceReplacements
let replacePageSourcesAtomically
let runtimePageIdsModifiedByExport
let server

const originalDOMMatrix = globalThis.DOMMatrix
const originalImageData = globalThis.ImageData
const originalPath2D = globalThis.Path2D

before(async () => {
  globalThis.DOMMatrix = DOMMatrix
  globalThis.ImageData = ImageData
  globalThis.Path2D = Path2D
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ applyPageSourceBatchAtomically, replacePageSourcesAtomically } = await server.ssrLoadModule(
    '/src/renderer/src/app/useCollection.ts'
  ))
  ;({ migrateFormValuesForSourceReplacements } = await server.ssrLoadModule(
    '/src/renderer/src/app/useFormValues.ts'
  ))
  ;({ formValueMigrationsForPageSourceReplacements } = await server.ssrLoadModule(
    '/src/renderer/src/app/useTranslationJob.ts'
  ))
  ;({ runtimePageIdsModifiedByExport } = await server.ssrLoadModule(
    '/src/renderer/src/app/useExport.ts'
  ))
  ;({ fillDocSources } = await server.ssrLoadModule('/src/renderer/src/forms/fill.ts'))
})

after(async () => {
  await server?.close()
  globalThis.DOMMatrix = originalDOMMatrix
  globalThis.ImageData = originalImageData
  globalThis.Path2D = originalPath2D
})

async function formPdf(pageCount) {
  const pdf = await PDFDocument.create()
  const pages = Array.from({ length: pageCount }, () => pdf.addPage([240, 120]))
  const field = pdf.getForm().createTextField('customer')
  field.addToPage(pages[0], { x: 20, y: 50, width: 180, height: 24 })
  return Uint8Array.from(await pdf.save())
}

function source(id, bytes) {
  return { id, bytes }
}

test('form values follow every candidate source across apply, undo, and redo', async () => {
  const original = source('source-original', await formPdf(2))
  const candidateOne = source('source-candidate-one', await formPdf(1))
  const candidateTwo = source('source-candidate-two', await formPdf(1))
  let docs = [
    {
      id: 'doc-1',
      name: 'Shared source',
      pages: [
        { id: 'page-1', source: original, pageIndex: 0 },
        { id: 'page-2', source: original, pageIndex: 1 }
      ]
    }
  ]
  const valuesRef = {
    current: {
      [original.id]: { customer: 'Alice' }
    }
  }
  let renderedValues = valuesRef.current
  const setValues = (next) => {
    renderedValues = next
  }
  const noMarks = {}
  const noElements = {}

  const replacements = [
    { pageId: 'page-1', source: candidateOne, pageIndex: 0 },
    { pageId: 'page-2', source: candidateTwo, pageIndex: 0 }
  ]
  const migrations = formValueMigrationsForPageSourceReplacements(docs, replacements)
  const entry = replacePageSourcesAtomically(
    docs,
    replacements,
    () => {},
    (next) => {
      docs = next
    }
  )
  migrateFormValuesForSourceReplacements(valuesRef, setValues, migrations)

  assert.deepEqual(valuesRef.current, {
    [original.id]: { customer: 'Alice' },
    [candidateOne.id]: { customer: 'Alice' },
    [candidateTwo.id]: { customer: 'Alice' }
  })
  assert.equal(renderedValues, valuesRef.current)
  assert.deepEqual(runtimePageIdsModifiedByExport(docs, noMarks, valuesRef.current, noElements), [
    'page-1',
    'page-2'
  ])
  assert.deepEqual([...(await fillDocSources(docs, valuesRef.current)).keys()].sort(), [
    candidateOne.id,
    candidateTwo.id
  ])

  applyPageSourceBatchAtomically(docs, entry, 'undo', (next) => {
    docs = next
  })
  assert.deepEqual(runtimePageIdsModifiedByExport(docs, noMarks, valuesRef.current, noElements), [
    'page-1',
    'page-2'
  ])
  assert.deepEqual([...(await fillDocSources(docs, valuesRef.current)).keys()], [original.id])

  applyPageSourceBatchAtomically(docs, entry, 'redo', (next) => {
    docs = next
  })
  assert.deepEqual(runtimePageIdsModifiedByExport(docs, noMarks, valuesRef.current, noElements), [
    'page-1',
    'page-2'
  ])
  assert.deepEqual([...(await fillDocSources(docs, valuesRef.current)).keys()].sort(), [
    candidateOne.id,
    candidateTwo.id
  ])
})
