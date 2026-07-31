import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence } from 'framer-motion'
import { computeLayout } from './canvas/layout'
import { Toolbar } from './components/Toolbar'
import { FullView } from './components/FullView'
import { CollectionCanvas } from './components/CollectionCanvas'
import type { CanvasHandle } from './components/Canvas'
import { useCollection } from './app/useCollection'
import { useFullView } from './app/useFullView'
import { useMarks } from './app/useMarks'
import { useFormValues } from './app/useFormValues'
import { useElements } from './app/useElements'
import { ACTIONS, useUndoStack } from './app/undo'
import { flipPages } from './canvas/flip-pages'
import { useExport } from './app/useExport'
import { useImport } from './app/useImport'
import { usePaste } from './app/usePaste'
import { useDragController } from './app/useDragController'
import { useKeyboardShortcuts } from './app/useKeyboardShortcuts'
import { useFind } from './app/useFind'
import { useSearchIndex } from './search/useSearchIndex'
import { FindProvider } from './search/FindContext'
import { FindBar } from './components/FindBar'
import { useAiBridge } from './app/ai-bridge/useAiBridge'
import { useAiChat } from './ai/useAiChat'
import { computeAiFocus } from './ai/focus'
import { useAiActivity } from './ai/activity/useAiActivity'
import { withActivity } from './ai/activity/tracker'
import { AiActivityProvider } from './ai/activity/context'
import { AiChatPanel } from './components/ai/AiChatPanel'
import { createPageMutationChannel } from './translation/job'
import { useTranslationJob } from './app/useTranslationJob'
import { TranslationPanel } from './components/translation/TranslationPanel'

const TOAST_MS = 4000

export default function App(): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [scale, setScale] = useState(1)
  const [renderVersion, setRenderVersion] = useState(0)
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const canvasRef = useRef<CanvasHandle | null>(null)

  const flash = useCallback((message: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current)
    setToast(message)
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS)
  }, [])

  const pageMutations = useMemo(createPageMutationChannel, [])
  const undoStack = useUndoStack()
  const markState = useMarks(undoStack.push)
  const formState = useFormValues()
  const elementState = useElements(undoStack.push)
  const collection = useCollection(flash, undoStack.push, pageMutations)
  const fullViewState = useFullView()
  const docs = collection.docs
  const layout = useMemo(() => computeLayout(docs), [docs])

  const searchIndex = useSearchIndex(docs, elementState.elements)

  const [aiOpen, setAiOpen] = useState(false)
  const aiFocus = useMemo(
    () => computeAiFocus(docs, collection.selected, fullViewState.hiddenPageId),
    [docs, collection.selected, fullViewState.hiddenPageId]
  )
  const aiActivity = useAiActivity()
  const { getOcrWords, ocrStatus } = searchIndex
  const translation = useTranslationJob({
    docs,
    getOcrWords,
    replacePageSources: collection.replacePageSources,
    migrateFormValues: formState.migrateSourceValues,
    pageMutations,
    onSelectPage: collection.selectPage
  })
  const aiOcr = useMemo(() => ({ getOcrWords, ocrStatus }), [getOcrWords, ocrStatus])
  const aiCollection = useMemo(
    () => ({
      ...collection,
      replacePageSource: (
        ...[pageId, source, pageIndex]: Parameters<typeof collection.replacePageSource>
      ) => collection.replacePageSource(pageId, source, pageIndex, { origin: 'chat' })
    }),
    [collection]
  )
  const aiMarkState = useMemo(
    () => ({
      ...markState,
      addMark: (...args: Parameters<typeof markState.addMark>) => {
        const result = markState.addMark(...args)
        if (args[2].length > 0) {
          pageMutations.emit({ pageIds: [args[0]], origin: 'chat' })
        }
        return result
      },
      clearMarks: (...args: Parameters<typeof markState.clearMarks>) => {
        const removed = markState.clearMarks(...args)
        if (removed > 0) pageMutations.emit({ pageIds: [args[0]], origin: 'chat' })
        return removed
      }
    }),
    [markState, pageMutations]
  )
  const aiElementState = useMemo(
    () => ({
      ...elementState,
      addInk: (...args: Parameters<typeof elementState.addInk>) => {
        const added = elementState.addInk(...args)
        if (added) pageMutations.emit({ pageIds: [args[0]], origin: 'chat' })
        return added
      },
      addTexts: (...args: Parameters<typeof elementState.addTexts>) => {
        const added = elementState.addTexts(...args)
        if (added.length > 0) pageMutations.emit({ pageIds: [args[0]], origin: 'chat' })
        return added
      }
    }),
    [elementState, pageMutations]
  )
  const aiFormState = useMemo(
    () => ({
      ...formState,
      setFieldValue: (...args: Parameters<typeof formState.setFieldValue>) => {
        const result = formState.setFieldValue(...args)
        const pageIds = docs
          .flatMap((doc) => doc.pages)
          .filter((page) => page.source.id === args[0])
          .map((page) => page.id)
        pageMutations.emit({ pageIds, origin: 'chat' })
        return result
      }
    }),
    [formState, docs, pageMutations]
  )
  const aiBridge = useAiBridge(
    aiCollection,
    aiElementState,
    aiFormState,
    aiMarkState,
    aiOcr,
    aiFocus
  )
  const trackedAiBridge = useMemo(
    () => withActivity(aiBridge, aiActivity.tracker),
    [aiBridge, aiActivity.tracker]
  )
  const aiChat = useAiChat(trackedAiBridge)
  const { busy: aiBusy } = aiChat
  const { clear: clearAiActivity } = aiActivity
  useEffect(() => {
    if (!aiBusy) clearAiActivity()
  }, [aiBusy, clearAiActivity])

  const find = useFind(searchIndex.search, searchIndex.version)
  const findState = useMemo(
    () => ({
      active: find.active,
      query: find.matchedQuery,
      matchingDocIds: find.result.docIds,
      matchingPageIds: find.result.pageIds,
      getOcrWords: searchIndex.getOcrWords
    }),
    [find.active, find.matchedQuery, find.result, searchIndex.getOcrWords]
  )

  const { exportCollection, exportZip } = useExport(
    docs,
    markState.marks,
    formState.values,
    elementState.elements,
    setBusy,
    flash,
    translation
  )
  const { addFiles, openViaDialog, addPagesToDoc, handleExternalDropFiles } = useImport(
    collection,
    setBusy,
    flash
  )
  const { handlePaste } = usePaste(collection, addFiles, setBusy, flash)

  const drag = useDragController({
    layout,
    canvasRef,
    movePageInto: collection.movePageInto,
    movePageToNewDoc: collection.movePageToNewDoc,
    onExternalDrop: handleExternalDropFiles
  })

  const onPaste = useCallback(() => void handlePaste(), [handlePaste])
  const { undo: popUndo, redo: popRedo } = undoStack
  const { applyUndo: applyMarkUndo, applyRedo: applyMarkRedo } = markState
  const { applyUndo: applyElementUndo, applyRedo: applyElementRedo } = elementState
  const { placePageAt, applyPageSource, applyPageSourceBatch } = collection
  const onUndo = useCallback(() => {
    const entry = popUndo()
    if (!entry) return
    if (entry.action === ACTIONS.MARK) {
      applyMarkUndo(entry)
      const pageIds =
        entry.value === 'restore'
          ? [
              ...new Set([
                ...Object.keys(entry.payload.before),
                ...Object.keys(entry.payload.after)
              ])
            ]
          : [entry.payload.pageId]
      pageMutations.emit({ pageIds, origin: 'undo' })
    } else if (entry.action === ACTIONS.ELEMENT) {
      applyElementUndo(entry)
      pageMutations.emit({ pageIds: [entry.payload.pageId], origin: 'undo' })
    } else if (entry.action === ACTIONS.PAGE_SOURCE) applyPageSource(entry, 'undo')
    else if (entry.action === ACTIONS.PAGE_SOURCE_BATCH) applyPageSourceBatch(entry, 'undo')
    else flipPages(() => placePageAt(entry.payload.pageId, entry.payload.from))
  }, [
    popUndo,
    applyMarkUndo,
    applyElementUndo,
    applyPageSource,
    applyPageSourceBatch,
    placePageAt,
    pageMutations
  ])
  const onRedo = useCallback(() => {
    const entry = popRedo()
    if (!entry) return
    if (entry.action === ACTIONS.MARK) {
      applyMarkRedo(entry)
      const pageIds =
        entry.value === 'restore'
          ? [
              ...new Set([
                ...Object.keys(entry.payload.before),
                ...Object.keys(entry.payload.after)
              ])
            ]
          : [entry.payload.pageId]
      pageMutations.emit({ pageIds, origin: 'redo' })
    } else if (entry.action === ACTIONS.ELEMENT) {
      applyElementRedo(entry)
      pageMutations.emit({ pageIds: [entry.payload.pageId], origin: 'redo' })
    } else if (entry.action === ACTIONS.PAGE_SOURCE) applyPageSource(entry, 'redo')
    else if (entry.action === ACTIONS.PAGE_SOURCE_BATCH) applyPageSourceBatch(entry, 'redo')
    else flipPages(() => placePageAt(entry.payload.pageId, entry.payload.to))
  }, [
    popRedo,
    applyMarkRedo,
    applyElementRedo,
    applyPageSource,
    applyPageSourceBatch,
    placePageAt,
    pageMutations
  ])

  const manualToggleMark = useCallback(
    (...args: Parameters<typeof markState.toggleMark>) => {
      const result = markState.toggleMark(...args)
      if (args[2].length > 0) pageMutations.emit({ pageIds: [args[0]], origin: 'manual' })
      return result
    },
    [markState, pageMutations]
  )
  const manualRestoreMarks = useCallback(
    (...args: Parameters<typeof markState.restoreMarks>) => {
      const next = args[0]
      const pageIds = [...new Set([...Object.keys(markState.marks), ...Object.keys(next)])].filter(
        (pageId) => markState.marks[pageId] !== next[pageId]
      )
      const result = markState.restoreMarks(...args)
      pageMutations.emit({ pageIds, origin: 'manual' })
      return result
    },
    [markState, pageMutations]
  )
  const manualSetFieldValue = useCallback(
    (...args: Parameters<typeof formState.setFieldValue>) => {
      const result = formState.setFieldValue(...args)
      const pageIds = docs
        .flatMap((doc) => doc.pages)
        .filter((page) => page.source.id === args[0])
        .map((page) => page.id)
      pageMutations.emit({ pageIds, origin: 'form' })
      return result
    },
    [formState, docs, pageMutations]
  )
  const manualAddInk = useCallback(
    (...args: Parameters<typeof elementState.addInk>) => {
      const added = elementState.addInk(...args)
      if (added) pageMutations.emit({ pageIds: [args[0]], origin: 'manual' })
      return added
    },
    [elementState, pageMutations]
  )
  const manualAddText = useCallback(
    (...args: Parameters<typeof elementState.addText>) => {
      const added = elementState.addText(...args)
      if (added) pageMutations.emit({ pageIds: [args[0]], origin: 'manual' })
      return added
    },
    [elementState, pageMutations]
  )
  const manualRemoveElement = useCallback(
    (...args: Parameters<typeof elementState.removeElement>) => {
      const existed = elementState.elements[args[0]]?.some((element) => element.id === args[1])
      const result = elementState.removeElement(...args)
      if (existed) pageMutations.emit({ pageIds: [args[0]], origin: 'manual' })
      return result
    },
    [elementState, pageMutations]
  )
  const manualMoveElement = useCallback(
    (...args: Parameters<typeof elementState.moveElement>) => {
      const existed = elementState.elements[args[0]]?.some((element) => element.id === args[1])
      const result = elementState.moveElement(...args)
      if (existed) pageMutations.emit({ pageIds: [args[0]], origin: 'manual' })
      return result
    },
    [elementState, pageMutations]
  )
  const manualToggleTextMark = useCallback(
    (...args: Parameters<typeof elementState.toggleTextMark>) => {
      const existed = elementState.elements[args[0]]?.some(
        (element) => element.id === args[1] && element.kind === 'text'
      )
      const result = elementState.toggleTextMark(...args)
      if (existed) pageMutations.emit({ pageIds: [args[0]], origin: 'manual' })
      return result
    },
    [elementState, pageMutations]
  )
  const manualUpdateText = useCallback(
    (...args: Parameters<typeof elementState.updateText>) => {
      const existed = elementState.elements[args[0]]?.some(
        (element) => element.id === args[1] && element.kind === 'text'
      )
      const result = elementState.updateText(...args)
      if (existed) pageMutations.emit({ pageIds: [args[0]], origin: 'manual' })
      return result
    },
    [elementState, pageMutations]
  )

  useKeyboardShortcuts({
    active: !fullViewState.fullView,
    selected: collection.selected,
    onDeletePage: collection.deletePage,
    onCopy: collection.copySelected,
    onPaste,
    onUndo,
    onRedo,
    onClearSelection: collection.clearSelection,
    findOpen: find.open,
    onOpenFind: find.openFind,
    onCloseFind: find.closeFind
  })

  const onScaleChange = useCallback((next: number) => setScale(next), [])
  const onSettle = useCallback(() => setRenderVersion((v) => v + 1), [])

  const fullViewRef = fullViewState.fullViewRef
  useEffect(() => {
    return window.api.onZoom((action) => {
      if (fullViewRef.current) return
      if (action === 'in') canvasRef.current?.zoomIn()
      else if (action === 'out') canvasRef.current?.zoomOut()
      else canvasRef.current?.reset()
    })
  }, [fullViewRef])

  useEffect(() => {
    return window.api.onMenu((action) => {
      if (action === 'open') void openViaDialog()
      else if (action === 'export-pdfx') void exportCollection('pdfx')
      else if (action === 'export-pdf') void exportCollection('pdf')
      else if (action === 'export-zip') void exportZip()
    })
  }, [openViaDialog, exportCollection, exportZip])

  const totalPages = docs.reduce((sum, d) => sum + d.pages.length, 0)
  const { fullView } = fullViewState
  const fullViewDoc = fullView ? docs.find((d) => d.id === fullView.docId) : undefined

  return (
    <FindProvider value={findState}>
      <AiActivityProvider value={aiActivity.view}>
        <div
          className={
            'app' + (drag.committing ? ' committing' : '') + (drag.dragKind ? ' dragging' : '')
          }
          onDragEnter={drag.handlers.onDragEnter}
          onDragOver={drag.handlers.onDragOver}
          onDragLeave={drag.handlers.onDragLeave}
          onDrop={drag.handlers.onDrop}
        >
          <Toolbar
            documentCount={docs.length}
            pageCount={totalPages}
            busy={busy}
            zoom={scale}
            aiOpen={aiOpen}
            translateOpen={translation.open}
            onZoomIn={() => canvasRef.current?.zoomIn()}
            onZoomOut={() => canvasRef.current?.zoomOut()}
            onZoomReset={() => canvasRef.current?.reset()}
            onOpen={openViaDialog}
            onExportPdf={() => exportCollection('pdf')}
            onExportZip={exportZip}
            onToggleAi={() => {
              translation.closePanel()
              setAiOpen((open) => !open)
            }}
            onToggleTranslate={() => {
              setAiOpen(false)
              if (translation.open) translation.closePanel()
              else translation.openPanel()
            }}
          />

          {find.open && (
            <FindBar
              query={find.query}
              result={find.result}
              ocrRemaining={searchIndex.ocrRemaining}
              hasScanned={searchIndex.hasScanned}
              ocrLanguage={searchIndex.ocrLanguage}
              onQuery={find.setQuery}
              onOcrLanguage={searchIndex.setOcrLanguage}
              onClose={find.closeFind}
            />
          )}

          <CollectionCanvas
            docs={docs}
            layout={layout}
            busy={busy}
            pagesDraggable={totalPages >= 2}
            renderVersion={renderVersion}
            selected={collection.selected}
            hiddenPageId={fullViewState.hiddenPageId}
            marks={markState.marks}
            formValues={formState.values}
            elements={elementState.elements}
            translationProvenance={translation.provenanceByPageId}
            dragKind={drag.dragKind}
            draggingPage={drag.draggingPage}
            dropTarget={drag.dropTarget}
            collapsedId={drag.collapsedId}
            externalCount={drag.externalCount}
            canvasRef={canvasRef}
            onScaleChange={onScaleChange}
            onSettle={onSettle}
            onBackgroundClick={collection.clearSelection}
            onOpen={openViaDialog}
            onSelectPage={collection.selectPage}
            onOpenPage={fullViewState.openPage}
            onPageDragStart={drag.startPageDrag}
            onPageDragEnd={drag.clearDrag}
            onTranslationProvenanceClick={(pageId) => {
              setAiOpen(false)
              translation.focusIssue(pageId)
            }}
            onAddPage={addPagesToDoc}
            onMoveDoc={collection.moveDoc}
            onRemoveDoc={collection.removeDoc}
            onRenameDoc={collection.renameDoc}
          />

          {fullView && fullViewDoc && (
            <FullView
              docs={docs}
              startDocId={fullView.docId}
              startPageId={fullView.pageId}
              originRect={fullView.originRect}
              marks={markState.marks}
              onToggleMark={manualToggleMark}
              onRestoreMarks={manualRestoreMarks}
              formValues={formState.values}
              onFieldChange={manualSetFieldValue}
              elements={elementState.elements}
              onAddInk={manualAddInk}
              onAddText={manualAddText}
              onRemoveElement={manualRemoveElement}
              onMoveElement={manualMoveElement}
              onToggleTextMark={manualToggleTextMark}
              onUpdateText={manualUpdateText}
              translationProvenance={translation.provenanceByPageId}
              onTranslationProvenanceClick={(pageId) => {
                setAiOpen(false)
                translation.focusIssue(pageId)
              }}
              onActivePageChange={fullViewState.setHiddenPageId}
              onClose={fullViewState.closeFullView}
            />
          )}

          <AnimatePresence>
            {aiOpen && (
              <AiChatPanel
                messages={aiChat.messages}
                busy={aiChat.busy}
                onSend={aiChat.send}
                onClose={() => setAiOpen(false)}
              />
            )}
          </AnimatePresence>

          {translation.open && <TranslationPanel job={translation} />}

          {toast && <div className="toast">{toast}</div>}
        </div>
      </AiActivityProvider>
    </FindProvider>
  )
}
