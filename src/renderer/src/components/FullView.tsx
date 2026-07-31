import { useEffect } from 'react'
import type { DocEntry } from '../types'
import type { MarkKind, MarkMap, MarkRect } from '../edit/types'
import { isMarkTool } from '../edit/types'
import type { FieldValue, FormValuesBySource } from '../forms/types'
import type { ElementMap, ElementPoint } from '../elements/types'
import type { TextSpan } from '../elements/text-marks'
import type { Rect } from './full-view/geometry'
import { useElementSelection } from './full-view/use-element-selection'
import { useFullViewState } from './full-view/use-full-view-state'
import { useFullViewControls } from './full-view/use-full-view-controls'
import { useFullViewLayout } from './full-view/use-full-view-layout'
import { useFullViewEffects } from './full-view/use-full-view-effects'
import { useFullViewInput } from './full-view/use-full-view-input'
import { useEditMode } from './full-view/edit/use-edit-mode'
import { ToolCursor } from './full-view/edit/ToolCursor'
import { FullViewChrome } from './full-view/FullViewChrome'
import { FullViewPages } from './full-view/FullViewPages'
import type { TranslationPageProvenance } from '../app/useTranslationJob'

interface FullViewProps {
  docs: DocEntry[]
  startDocId: string
  startPageId: string
  originRect: Rect | null
  marks: MarkMap
  onToggleMark: (pageId: string, kind: MarkKind, rects: MarkRect[]) => void
  onRestoreMarks: (map: MarkMap) => void
  formValues: FormValuesBySource
  onFieldChange: (sourceId: string, fieldName: string, value: FieldValue) => void
  elements: ElementMap
  onAddInk: (pageId: string, points: ElementPoint[], pageWidth: number, pageHeight: number) => void
  onAddText: (
    pageId: string,
    text: string,
    origin: ElementPoint,
    pageWidth: number,
    pageHeight: number
  ) => void
  onRemoveElement: (pageId: string, elementId: string) => void
  onMoveElement: (pageId: string, elementId: string, dx: number, dy: number) => void
  onToggleTextMark: (pageId: string, elementId: string, kind: MarkKind, span: TextSpan) => void
  onUpdateText: (
    pageId: string,
    elementId: string,
    text: string,
    pageWidth: number,
    pageHeight: number
  ) => void
  onActivePageChange: (pageId: string) => void
  translationProvenance: Readonly<Record<string, TranslationPageProvenance>>
  onTranslationProvenanceClick: (pageId: string) => void
  onClose: () => void
}

export function FullView({
  docs,
  startDocId,
  startPageId,
  originRect,
  marks,
  onToggleMark,
  onRestoreMarks,
  formValues,
  onFieldChange,
  elements,
  onAddInk,
  onAddText,
  onRemoveElement,
  onMoveElement,
  onToggleTextMark,
  onUpdateText,
  onActivePageChange,
  translationProvenance,
  onTranslationProvenanceClick,
  onClose
}: FullViewProps): React.JSX.Element {
  const s = useFullViewState(docs, startDocId, startPageId, originRect)
  const edit = useEditMode(marks, onRestoreMarks)
  const selection = useElementSelection(edit.editing && isMarkTool(edit.tool), onRemoveElement)

  useEffect(() => {
    if (!edit.editing || !edit.tool) return
    const active = document.activeElement
    if (
      active instanceof HTMLElement &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
    ) {
      active.blur()
    }
  }, [edit.editing, edit.tool])

  const controls = useFullViewControls({
    scrollRef: s.scrollRef,
    closingRef: s.closingRef,
    editingRef: edit.editingRef,
    docsRef: s.docsRef,
    vpRef: s.vpRef,
    curRef: s.curRef,
    phaseRef: s.phaseRef,
    setView: s.setView,
    setPhase: s.setPhase,
    setFlip: s.setFlip,
    setFlipTransition: s.setFlipTransition,
    setRevealed: s.setRevealed,
    onClose
  })

  const { resetView } = controls
  useEffect(() => {
    if (!edit.editing) resetView()
  }, [edit.editing, resetView])

  useFullViewLayout({
    scrollRef: s.scrollRef,
    curRef: s.curRef,
    originRect,
    vw: s.vw,
    vh: s.vh,
    setPhase: s.setPhase,
    setFlip: s.setFlip,
    setFlipTransition: s.setFlipTransition,
    setRevealed: s.setRevealed
  })
  useFullViewEffects({
    scrollRef: s.scrollRef,
    scrollRaf: s.scrollRaf,
    docsRef: s.docsRef,
    vpRef: s.vpRef,
    pageId: s.page.id,
    onActivePageChange,
    vw: s.vw,
    vh: s.vh,
    fit: s.fit,
    view: s.view,
    curDi: s.current.di,
    curPi: s.current.pi,
    setViewport: s.setViewport,
    setView: s.setView,
    setCurrent: s.setCurrent,
    setRenderVersion: s.setRenderVersion
  })
  useFullViewInput({
    scrollRef: s.scrollRef,
    zoomedRef: s.zoomedRef,
    phaseRef: s.phaseRef,
    editingRef: edit.editingRef,
    finishEdit: edit.finishEdit,
    ...controls
  })

  const animating = s.phase !== 'open'
  const chromeOpacity = s.revealed ? 1 : 0

  return (
    <div className="full-view">
      <div className="full-backdrop" style={{ opacity: chromeOpacity }} />
      <FullViewPages
        scrollRef={s.scrollRef}
        drag={s.drag}
        draggedRef={s.draggedRef}
        docs={docs}
        viewport={s.viewport}
        di={s.di}
        pi={s.pi}
        view={s.view}
        fit={s.fit}
        vw={s.vw}
        vh={s.vh}
        zoomed={s.zoomed}
        interactive={s.interactive}
        animating={animating}
        flip={s.flip}
        flipTransition={s.flipTransition}
        renderVersion={s.renderVersion}
        marks={marks}
        hasSelection={selection.selected !== null}
        selectTool={edit.editing ? edit.tool : null}
        onMark={(pageId, rects) => {
          if (isMarkTool(edit.tool)) onToggleMark(pageId, edit.tool, rects)
        }}
        formValues={formValues}
        onFieldChange={onFieldChange}
        elements={elements}
        selectedElementId={selection.selected?.elementId ?? null}
        onSelectElement={selection.selectElement}
        onMoveElement={onMoveElement}
        onDraw={onAddInk}
        onAddText={onAddText}
        onMarkText={(pageId, elementId, span) => {
          if (isMarkTool(edit.tool)) onToggleTextMark(pageId, elementId, edit.tool, span)
        }}
        onUpdateText={onUpdateText}
        translationProvenance={translationProvenance}
        onTranslationProvenanceClick={onTranslationProvenanceClick}
        setView={s.setView}
        resetView={controls.resetView}
        applyZoom={controls.applyZoom}
        runClose={controls.runClose}
      />
      {edit.editing && <div className="edit-glow" />}
      <FullViewChrome
        chromeOpacity={chromeOpacity}
        docName={s.doc.name}
        pi={s.pi}
        pageCount={s.doc.pages.length}
        editing={edit.editing}
        tool={edit.tool}
        canRevert={edit.canRevert}
        onEnterEdit={edit.enterEdit}
        onFinishEdit={edit.finishEdit}
        onRevert={edit.revert}
        onToggleTool={edit.toggleTool}
        runClose={controls.runClose}
        navByKey={controls.navByKey}
      />
      {edit.editing && isMarkTool(edit.tool) && <ToolCursor tool={edit.tool} />}
    </div>
  )
}
