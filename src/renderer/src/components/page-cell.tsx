import { memo } from 'react'
import { useAiActivePages, useAiFlashPages } from '../ai/activity/context'
import type { PageEntry } from '../types'
import type { OcrWord } from '../ocr/types'
import type { Mark } from '../edit/types'
import { hasAnyValue } from '../forms/types'
import type { PageElement } from '../elements/types'
import type { FormValues } from '../forms/types'
import { pageDisplayWidth } from '../canvas/layout'
import { PageView } from './PageView'
import { MarkLayer } from './MarkLayer'
import { ElementsLayer } from './elements/ElementsLayer'
import { FormLayer } from './forms/FormLayer'
import { buildPageDragImage } from './page-drag-image'
import type { TranslationPageProvenance } from '../app/useTranslationJob'

interface PageCellProps {
  docId: string
  page: PageEntry
  pageHeight: number
  renderVersion: number
  selected: boolean
  collapsed: boolean
  hidden: boolean
  dimmed: boolean
  highlightQuery: string | undefined
  ocrWords: OcrWord[] | undefined
  marks: Mark[] | undefined
  formValues: FormValues | undefined
  elements: PageElement[] | undefined
  pagesDraggable: boolean
  visibleNumber: number
  translationProvenance: TranslationPageProvenance | undefined
  onSelectPage: (docId: string, pageId: string) => void
  onOpenPage: (docId: string, pageId: string) => void
  onPageDragStart: (docId: string, pageId: string) => void
  onPageDragEnd: () => void
  onTranslationProvenanceClick: (pageId: string) => void
}

function PageCellImpl({
  docId,
  page,
  pageHeight,
  renderVersion,
  selected,
  collapsed,
  hidden,
  dimmed,
  highlightQuery,
  ocrWords,
  marks,
  formValues,
  elements,
  pagesDraggable,
  visibleNumber,
  translationProvenance,
  onSelectPage,
  onOpenPage,
  onPageDragStart,
  onPageDragEnd,
  onTranslationProvenanceClick
}: PageCellProps): React.JSX.Element {
  const aiActive = useAiActivePages().has(page.id)
  const aiFlash = useAiFlashPages().has(page.id)
  return (
    <div
      data-page-id={page.id}
      className={
        'page' +
        (selected ? ' selected' : '') +
        (collapsed ? ' collapsing' : '') +
        (dimmed ? ' dimmed' : '') +
        (aiActive ? ' ai-active' : '')
      }
      style={
        collapsed
          ? {
              width: 0,
              height: pageHeight,
              position: 'absolute',
              opacity: 0,
              pointerEvents: 'none'
            }
          : {
              width: pageDisplayWidth(page.width, page.height),
              height: pageHeight,
              visibility: hidden ? 'hidden' : undefined
            }
      }
      draggable={pagesDraggable}
      onClick={(e) => {
        e.stopPropagation()
        onSelectPage(docId, page.id)
      }}
      onDoubleClick={(e) => {
        e.stopPropagation()
        onOpenPage(docId, page.id)
      }}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-pdfx-page', page.id)
        e.dataTransfer.effectAllowed = 'move'
        const el = e.currentTarget as HTMLElement
        const rect = el.getBoundingClientRect()
        const img = buildPageDragImage(el, rect)
        e.dataTransfer.setDragImage(img, e.clientX - rect.left, e.clientY - rect.top)
        window.setTimeout(() => img.remove(), 0)
        onPageDragStart(docId, page.id)
      }}
      onDragEnd={onPageDragEnd}
    >
      <PageView
        pdf={page.source.pdf}
        pageNumber={page.pageIndex + 1}
        naturalWidth={page.width}
        naturalHeight={page.height}
        version={renderVersion}
        highlightQuery={highlightQuery}
        ocrWords={ocrWords}
        translationProvenance={translationProvenance}
        onTranslationProvenanceClick={() => onTranslationProvenanceClick(page.id)}
      />
      {hasAnyValue(formValues) && (
        <FormLayer
          pdf={page.source.pdf}
          pageNumber={page.pageIndex + 1}
          naturalHeight={page.height}
          values={formValues!}
          readOnly
        />
      )}
      {elements && elements.length > 0 && (
        <ElementsLayer
          elements={elements}
          naturalWidth={page.width}
          naturalHeight={page.height}
          interactive={false}
          selectedId={null}
          onSelect={() => {}}
        />
      )}
      {marks && marks.length > 0 && <MarkLayer marks={marks} />}
      {aiActive && <div className="ai-glow" />}
      {aiFlash && <div className="ai-flash" />}
      <span className="page-number">{visibleNumber}</span>
    </div>
  )
}

export const PageCell = memo(PageCellImpl)
