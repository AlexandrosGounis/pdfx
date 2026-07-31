import { PDFDocument } from 'pdf-lib'
import type { PDFPage } from 'pdf-lib'

import { MANIFEST_DESCRIPTION, MANIFEST_NAME, PDFX_VERSION } from './constants'
import { drawMarks } from './marks'
import { drawElements, hasTextElements } from './elements'
import { embedElementFonts } from './elements/fonts'
import type { ElementFonts } from './elements/fonts'
import { registerAcroForm } from './form-fields'
import {
  hasCatalogNameEntry,
  preserveCandidateNavigation,
  remapExportNavigation
} from './navigation'
import type { ExportDocument, ExportPage, PdfxManifest, RasterExportPage } from './format'
import { sha256 } from '../translation/hash'

interface BuildContext {
  output: PDFDocument
  sources: Map<string, PDFDocument>
  sourceHashes: Map<string, Promise<string>>
  fonts: ElementFonts | null
  omitGeneratedPdfxManifest: boolean
}

const createContext = (
  output: PDFDocument,
  options: { omitGeneratedPdfxManifest?: boolean } = {}
): BuildContext => ({
  output,
  sources: new Map(),
  sourceHashes: new Map(),
  fonts: null,
  omitGeneratedPdfxManifest: options.omitGeneratedPdfxManifest === true
})

async function elementFonts(
  ctx: BuildContext,
  page: ExportPage
): Promise<ElementFonts | undefined> {
  if (!hasTextElements(page.elements)) return undefined
  ctx.fonts = await embedElementFonts(ctx.output, page.elements, ctx.fonts)
  return ctx.fonts
}

async function addRasterPage(output: PDFDocument, page: RasterExportPage): Promise<PDFPage> {
  const image = await output.embedPng(page.png)
  const added = output.addPage([page.width, page.height])
  added.drawImage(image, { x: 0, y: 0, width: page.width, height: page.height })
  return added
}

async function addExportPage(ctx: BuildContext, page: ExportPage): Promise<void> {
  const fonts = await elementFonts(ctx, page)
  if (page.kind === 'raster') {
    const added = await addRasterPage(ctx.output, page)
    drawElements(added, page.elements, fonts)
    return
  }
  let source = ctx.sources.get(page.sourceKey)
  if (!source) {
    source = await PDFDocument.load(page.bytes, { ignoreEncryption: true })
    ctx.sources.set(page.sourceKey, source)
  }
  let sourceHash = ctx.sourceHashes.get(page.sourceKey)
  if (!sourceHash) {
    sourceHash = sha256(page.bytes)
    ctx.sourceHashes.set(page.sourceKey, sourceHash)
  }
  const [copied] = await ctx.output.copyPages(source, [page.pageIndex])
  ctx.output.addPage(copied)
  await preserveCandidateNavigation({
    sourceDoc: source,
    sourceBytes: page.bytes,
    sourceHash: await sourceHash,
    sourcePageIndex: page.pageIndex,
    sourceNavigationTrusted: page.navigationTrusted,
    candidateDoc: ctx.output,
    candidatePageIndex: ctx.output.getPageCount() - 1,
    omitGeneratedPdfxManifest: ctx.omitGeneratedPdfxManifest
  })
  drawElements(copied, page.elements, fonts)
  drawMarks(copied, page.marks)
}

export async function buildPdf(pages: ExportPage[]): Promise<Uint8Array> {
  const output = await PDFDocument.create()
  const ctx = createContext(output, { omitGeneratedPdfxManifest: true })
  for (const page of pages) {
    await addExportPage(ctx, page)
  }
  remapExportNavigation(output)
  await registerAcroForm(output)
  output.setProducer(`PDFX ${PDFX_VERSION}`)
  return output.save()
}

export async function buildPdfx(documents: ExportDocument[], title: string): Promise<Uint8Array> {
  const output = await PDFDocument.create()
  const manifest: PdfxManifest = { pdfx: PDFX_VERSION, title, documents: [] }
  const ctx = createContext(output, { omitGeneratedPdfxManifest: true })

  for (const doc of documents) {
    if (doc.pages.length === 0) continue
    for (const page of doc.pages) {
      await addExportPage(ctx, page)
    }
    manifest.documents.push({ name: doc.name, pages: doc.pages.length })
  }

  remapExportNavigation(output)
  await registerAcroForm(output)

  if (hasCatalogNameEntry(output, 'EmbeddedFiles', MANIFEST_NAME)) {
    throw new Error(`${MANIFEST_NAME} conflicts with an existing source attachment`)
  }
  await output.attach(new TextEncoder().encode(JSON.stringify(manifest, null, 2)), MANIFEST_NAME, {
    mimeType: 'application/json',
    description: MANIFEST_DESCRIPTION,
    creationDate: new Date(),
    modificationDate: new Date()
  })

  output.setTitle(title)
  output.setProducer(`PDFX ${PDFX_VERSION}`)
  output.setKeywords(['PDFX'])

  return output.save()
}
