import { useCallback } from 'react'
import { zipSync } from 'fflate'
import { buildPdf, buildPdfx, stripExtension } from '../pdfx/format'
import { prepareExportPage } from '../pdfx/export-pages'
import { fillDocSources } from '../forms/fill'
import type { DocEntry } from '../types'
import type { MarkMap } from '../edit/types'
import { hasAnyValue, type FormValuesBySource } from '../forms/types'
import type { ElementMap } from '../elements/types'
import {
  buildTranslationExportReport,
  type TranslationExportCapture,
  type TranslationExportSnapshot
} from '../translation/job'
import { canonicalizeJson, sha256 } from '../translation/hash'

const PDFX_FILTER = { name: 'PDFX', extensions: ['pdfx'] }
const PDF_FILTER = { name: 'PDF', extensions: ['pdf'] }
const ZIP_FILTER = { name: 'ZIP', extensions: ['zip'] }
const ILLEGAL_FILENAME_CHARS = /[\\/:*?"<>|]/g

export interface TranslationExportBinding {
  captureForExport(
    orderedRuntimePageIds: readonly string[],
    modifiedRuntimePageIds: readonly string[]
  ): TranslationExportCapture
  validateExport(snapshot: TranslationExportSnapshot): void
  finalizeExport(snapshot: TranslationExportSnapshot, exportHash: string): Promise<void>
}

export interface SaveTranslatedExportInput {
  path: string
  bytes: Uint8Array
  snapshot: TranslationExportSnapshot
  writeFile(path: string, bytes: Uint8Array): Promise<string>
  validate?(snapshot: TranslationExportSnapshot): void | Promise<void>
  finalize(snapshot: TranslationExportSnapshot, exportHash: string): Promise<void>
}

export interface SavedTranslatedExport {
  savedName: string
  reportName: string
  reportPath: string
  exportHash: string
}

export type SavedCapturedTranslationExport =
  | { kind: 'ordinary'; savedName: string }
  | ({ kind: 'translated' } & SavedTranslatedExport)

export interface SaveCapturedTranslationExportInput {
  capture: TranslationExportCapture
  path: string
  bytes: Uint8Array
  writeFile(path: string, bytes: Uint8Array): Promise<string>
  validate?(snapshot: TranslationExportSnapshot): void | Promise<void>
  finalize(snapshot: TranslationExportSnapshot, exportHash: string): Promise<void>
}

export class TranslationExportBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TranslationExportBlockedError'
  }
}

export class TranslationExportProvenanceError extends Error {
  readonly pdfSaved = true

  constructor(
    message: string,
    readonly savedName: string,
    readonly reportPath: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'TranslationExportProvenanceError'
  }
}

function assertTranslationExportCaptureWritable(
  capture: TranslationExportCapture
): asserts capture is Exclude<TranslationExportCapture, { kind: 'blocked' }> {
  if (capture.kind === 'blocked') {
    throw new TranslationExportBlockedError(capture.reason)
  }
}

function translationReportPath(path: string, exportHash: string): string {
  return `${path}.translation-${exportHash}.json`
}

export function runtimePageIdsModifiedByExport(
  docs: readonly DocEntry[],
  marks: MarkMap,
  formValues: FormValuesBySource,
  elements: ElementMap
): string[] {
  const modified = new Set<string>()
  for (const doc of docs) {
    for (const page of doc.pages) {
      if (
        (marks[page.id]?.length ?? 0) > 0 ||
        (elements[page.id]?.length ?? 0) > 0 ||
        hasAnyValue(formValues[page.source.id])
      ) {
        modified.add(page.id)
      }
    }
  }
  return [...modified]
}

export async function saveTranslatedExport({
  path,
  bytes,
  snapshot,
  writeFile,
  validate,
  finalize
}: SaveTranslatedExportInput): Promise<SavedTranslatedExport> {
  const exportHash = await sha256(bytes)
  const savedName = await writeFile(path, bytes)
  const reportPath = translationReportPath(path, exportHash)
  try {
    await validate?.(snapshot)
    const report = buildTranslationExportReport(snapshot, exportHash)
    const reportBytes = new TextEncoder().encode(canonicalizeJson(report))
    const reportName = await writeFile(reportPath, reportBytes)
    await validate?.(snapshot)
    await finalize(snapshot, exportHash)
    return { savedName, reportName, reportPath, exportHash }
  } catch (cause) {
    throw new TranslationExportProvenanceError(
      `PDF saved, but translation provenance was not finalized: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      savedName,
      reportPath,
      { cause }
    )
  }
}

export async function saveCapturedTranslationExport({
  capture,
  path,
  bytes,
  writeFile,
  validate,
  finalize
}: SaveCapturedTranslationExportInput): Promise<SavedCapturedTranslationExport> {
  assertTranslationExportCaptureWritable(capture)
  if (capture.kind === 'ordinary') {
    return {
      kind: 'ordinary',
      savedName: await writeFile(path, bytes)
    }
  }
  return {
    kind: 'translated',
    ...(await saveTranslatedExport({
      path,
      bytes,
      snapshot: capture.snapshot,
      writeFile,
      validate,
      finalize
    }))
  }
}

export function useExport(
  docs: DocEntry[],
  marks: MarkMap,
  formValues: FormValuesBySource,
  elements: ElementMap,
  setBusy: (busy: boolean) => void,
  flash: (message: string) => void,
  translationExport?: TranslationExportBinding
) {
  const preparePages = useCallback(
    (doc: DocEntry, filled: Map<string, Uint8Array>) =>
      Promise.all(
        doc.pages.map((p) =>
          prepareExportPage(p, marks[p.id], filled.get(p.source.id), elements[p.id])
        )
      ),
    [marks, elements]
  )

  const exportCollection = useCallback(
    async (kind: 'pdfx' | 'pdf') => {
      if (docs.length === 0) {
        flash('Nothing to export')
        return
      }
      const path = await window.api.chooseSavePath(
        `untitled.${kind}`,
        kind === 'pdfx' ? PDFX_FILTER : PDF_FILTER
      )
      if (!path) return
      setBusy(true)
      try {
        const orderedRuntimePageIds = docs.flatMap((doc) => doc.pages.map((page) => page.id))
        const translationCapture = translationExport?.captureForExport(
          orderedRuntimePageIds,
          runtimePageIdsModifiedByExport(docs, marks, formValues, elements)
        ) ?? { kind: 'ordinary' as const }
        assertTranslationExportCaptureWritable(translationCapture)
        const filename = path.split(/[\\/]/).pop() ?? `untitled.${kind}`
        const filled = await fillDocSources(docs, formValues)
        const documents = await Promise.all(
          docs.map(async (doc) => ({ name: doc.name, pages: await preparePages(doc, filled) }))
        )
        const bytes = await buildPdfx(documents, stripExtension(filename).replace(/\.pdf$/i, ''))
        const saved = await saveCapturedTranslationExport({
          capture: translationCapture,
          path,
          bytes,
          writeFile: (target, payload) => window.api.writeFile(target, payload),
          validate: (snapshot) => translationExport?.validateExport(snapshot),
          finalize: (snapshot, exportHash) => {
            if (!translationExport) {
              throw new Error('Translation export binding is unavailable.')
            }
            return translationExport.finalizeExport(snapshot, exportHash)
          }
        })
        if (saved.kind === 'translated') {
          flash(`Saved ${saved.savedName}; translation report ${saved.reportName}`)
        } else {
          flash(`Saved ${saved.savedName}`)
        }
      } catch (error) {
        console.error('Export failed', error)
        if (error instanceof TranslationExportBlockedError) {
          flash(error.message)
        } else if (error instanceof TranslationExportProvenanceError) {
          const reportName = error.reportPath.split(/[\\/]/).pop() ?? 'translation report'
          flash(
            `Saved ${error.savedName}, but translation provenance was not finalized. Retry export; expected report ${reportName}`
          )
        } else {
          flash('Export failed')
        }
      } finally {
        setBusy(false)
      }
    },
    [docs, marks, preparePages, formValues, elements, flash, setBusy, translationExport]
  )

  const exportZip = useCallback(async () => {
    if (docs.length === 0) {
      flash('Nothing to export')
      return
    }
    const path = await window.api.chooseSavePath('untitled.zip', ZIP_FILTER)
    if (!path) return
    setBusy(true)
    try {
      const orderedRuntimePageIds = docs.flatMap((doc) => doc.pages.map((page) => page.id))
      const translationCapture = translationExport?.captureForExport(
        orderedRuntimePageIds,
        runtimePageIdsModifiedByExport(docs, marks, formValues, elements)
      ) ?? { kind: 'ordinary' as const }
      assertTranslationExportCaptureWritable(translationCapture)
      const filled = await fillDocSources(docs, formValues)
      const entries: Record<string, Uint8Array> = {}
      const used = new Set<string>()
      for (const doc of docs) {
        const safeName = doc.name.replace(ILLEGAL_FILENAME_CHARS, '-').trim() || 'Untitled'
        let filename = `${safeName}.pdf`
        for (let n = 2; used.has(filename); n++) filename = `${safeName} (${n}).pdf`
        used.add(filename)
        entries[filename] = await buildPdf(await preparePages(doc, filled))
      }
      const saved = await saveCapturedTranslationExport({
        capture: translationCapture,
        path,
        bytes: zipSync(entries),
        writeFile: (target, payload) => window.api.writeFile(target, payload),
        validate: (snapshot) => translationExport?.validateExport(snapshot),
        finalize: (snapshot, exportHash) => {
          if (!translationExport) {
            throw new Error('Translation export binding is unavailable.')
          }
          return translationExport.finalizeExport(snapshot, exportHash)
        }
      })
      if (saved.kind === 'translated') {
        flash(`Saved ${saved.savedName}; translation report ${saved.reportName}`)
      } else {
        flash(`Saved ${saved.savedName}`)
      }
    } catch (error) {
      console.error('Export failed', error)
      if (error instanceof TranslationExportBlockedError) {
        flash(error.message)
      } else if (error instanceof TranslationExportProvenanceError) {
        const reportName = error.reportPath.split(/[\\/]/).pop() ?? 'translation report'
        flash(
          `Saved ${error.savedName}, but translation provenance was not finalized. Retry export; expected report ${reportName}`
        )
      } else {
        flash('Export failed')
      }
    } finally {
      setBusy(false)
    }
  }, [docs, marks, preparePages, formValues, elements, flash, setBusy, translationExport])

  return { exportCollection, exportZip }
}
