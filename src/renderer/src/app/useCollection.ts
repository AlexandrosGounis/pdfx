import { useCallback, useRef, useState } from 'react'
import * as docOps from './doc-ops/docs'
import * as pageOps from './doc-ops/pages'
import * as moveOps from './doc-ops/move'
import { useClipboard } from './useClipboard'
import { ACTIONS } from './undo'
import type {
  PagePlacement,
  PageSourceBatchSwap,
  PageSourceBatchUndoEntry,
  PageSourceUndoEntry,
  UndoEntry
} from './undo'
import type { SelectedTarget } from './selection'
import type { PageRef } from './types'
import type { DocEntry, PageEntry, PdfSource } from '../types'
import type {
  ExpectedPageSource,
  PageMutationChannel,
  PageMutationOrigin
} from '../translation/job'

export interface ReplacePageSourcesOptions {
  emitMutation?: boolean
  origin?: PageMutationOrigin
  expectedSources?: readonly ExpectedPageSource[]
}

function swappedDocs(docs: DocEntry[], swaps: readonly PageSourceBatchSwap[]): DocEntry[] {
  const byPageId = new Map(swaps.map((swap) => [swap.pageId, swap]))
  return docs.map((doc) => {
    if (!doc.pages.some((page) => byPageId.has(page.id))) return doc
    return {
      ...doc,
      pages: doc.pages.map((page) => {
        const swap = byPageId.get(page.id)
        return swap ? { ...page, source: swap.source, pageIndex: swap.pageIndex } : page
      })
    }
  })
}

function validateBatch(
  docs: readonly DocEntry[],
  replacements: readonly PageSourceBatchSwap[]
): PageSourceBatchSwap[] {
  if (replacements.length === 0) {
    throw new Error('Page source batch cannot be empty')
  }
  const pageIds = new Set<string>()
  const pages = new Map(docs.flatMap((doc) => doc.pages).map((page) => [page.id, page]))
  return replacements.map((replacement) => {
    if (pageIds.has(replacement.pageId)) {
      throw new Error(`Page source batch contains duplicate page ${replacement.pageId}`)
    }
    pageIds.add(replacement.pageId)
    if (!pages.has(replacement.pageId)) {
      throw new Error(`Page source batch references missing page ${replacement.pageId}`)
    }
    if (!Number.isInteger(replacement.pageIndex) || replacement.pageIndex < 0) {
      throw new Error(`Page source batch has invalid index for page ${replacement.pageId}`)
    }
    return { ...replacement }
  })
}

function validateExpectedSources(
  docs: readonly DocEntry[],
  replacements: readonly PageSourceBatchSwap[],
  expectedSources: readonly ExpectedPageSource[] | undefined
): void {
  if (!expectedSources) return
  if (expectedSources.length !== replacements.length) {
    throw new Error('Page source compare-and-swap does not cover the complete batch')
  }
  const expectedByPageId = new Map<string, ExpectedPageSource>()
  for (const expected of expectedSources) {
    if (expectedByPageId.has(expected.pageId)) {
      throw new Error(`Page source compare-and-swap duplicates page ${expected.pageId}`)
    }
    expectedByPageId.set(expected.pageId, expected)
  }
  const pages = new Map(docs.flatMap((doc) => doc.pages).map((page) => [page.id, page]))
  for (const replacement of replacements) {
    const expected = expectedByPageId.get(replacement.pageId)
    const current = pages.get(replacement.pageId)
    if (
      !expected ||
      !current ||
      current.source.id !== expected.expectedRevision ||
      current.pageIndex !== expected.expectedPageIndex
    ) {
      throw new Error(`Page source compare-and-swap failed for page ${replacement.pageId}`)
    }
  }
}

export function replacePageSourcesAtomically(
  docs: DocEntry[],
  replacements: readonly PageSourceBatchSwap[],
  pushUndo: (entry: UndoEntry) => void,
  setDocs: (docs: DocEntry[]) => void,
  mutations?: PageMutationChannel,
  options: ReplacePageSourcesOptions = {}
): PageSourceBatchUndoEntry {
  const after = validateBatch(docs, replacements)
  validateExpectedSources(docs, after, options.expectedSources)
  const pages = new Map(docs.flatMap((doc) => doc.pages).map((page) => [page.id, page]))
  const before = after.map(({ pageId }) => {
    const page = pages.get(pageId) as PageEntry
    return { pageId, source: page.source, pageIndex: page.pageIndex }
  })
  const entry: PageSourceBatchUndoEntry = {
    action: ACTIONS.PAGE_SOURCE_BATCH,
    value: 'batch',
    payload: { before, after }
  }
  const next = swappedDocs(docs, after)
  pushUndo(entry)
  setDocs(next)
  if (options.emitMutation !== false) {
    mutations?.emit({
      pageIds: after.map(({ pageId }) => pageId),
      origin: options.origin ?? 'manual'
    })
  }
  return entry
}

export function applyPageSourceBatchAtomically(
  docs: DocEntry[],
  entry: PageSourceBatchUndoEntry,
  direction: 'undo' | 'redo',
  setDocs: (docs: DocEntry[]) => void,
  mutations?: PageMutationChannel
): void {
  const swaps = direction === 'undo' ? entry.payload.before : entry.payload.after
  validateBatch(docs, swaps)
  setDocs(swappedDocs(docs, swaps))
  mutations?.emit({
    pageIds: swaps.map(({ pageId }) => pageId),
    origin: direction
  })
}

export function useCollection(
  flash: (message: string) => void,
  pushUndo: (entry: UndoEntry) => void,
  mutations?: PageMutationChannel
) {
  const [docs, setDocs] = useState<DocEntry[]>([])
  const [selected, setSelected] = useState<PageRef | null>(null)
  const docsRef = useRef(docs)
  docsRef.current = docs

  const { copySelected, pasteAfterSelected } = useClipboard(
    docs,
    selected,
    setDocs,
    setSelected,
    flash
  )

  const selectPage = useCallback((docId: string, pageId: string) => {
    setSelected({ docId, pageId })
  }, [])

  const clearSelection = useCallback(() => setSelected(null), [])

  const removeDoc = useCallback((id: string) => {
    setDocs((prev) => docOps.removeDoc(prev, id))
    setSelected((sel) => (sel?.docId === id ? null : sel))
  }, [])

  const renameDoc = useCallback((id: string, name: string) => {
    setDocs((prev) => docOps.renameDoc(prev, id, name))
  }, [])

  const moveDoc = useCallback((id: string, direction: -1 | 1) => {
    setDocs((prev) => docOps.reorderDoc(prev, id, direction))
  }, [])

  const deletePage = useCallback((target: PageRef) => {
    const doc = docsRef.current.find((d) => d.id === target.docId)
    const index = doc?.pages.findIndex((p) => p.id === target.pageId) ?? -1
    if (!doc || index === -1) return
    const pages = doc.pages.filter((p) => p.id !== target.pageId)
    const neighbor = pages[Math.min(index, pages.length - 1)]
    setDocs((prev) =>
      prev.map((d) => (d.id === doc.id ? { ...d, pages } : d)).filter((d) => d.pages.length > 0)
    )
    setSelected(neighbor ? { docId: doc.id, pageId: neighbor.id } : null)
  }, [])

  const insertPagesAfter = useCallback((target: SelectedTarget, entries: PageEntry[]) => {
    if (entries.length === 0) return
    setDocs((prev) => pageOps.insertPagesAfter(prev, target.doc.id, target.index, entries))
    setSelected({ docId: target.doc.id, pageId: entries[entries.length - 1].id })
  }, [])

  const appendPagesToDoc = useCallback((docId: string, entries: PageEntry[]) => {
    if (entries.length === 0) return
    setDocs((prev) => pageOps.appendPages(prev, docId, entries))
    setSelected({ docId, pageId: entries[entries.length - 1].id })
  }, [])

  const insertPagesIntoDoc = useCallback((docId: string, index: number, entries: PageEntry[]) => {
    if (entries.length === 0) return
    setDocs((prev) => pageOps.insertPagesIntoDoc(prev, docId, index, entries))
    setSelected({ docId, pageId: entries[entries.length - 1].id })
  }, [])

  const recordPageMove = useCallback(
    (prev: DocEntry[], next: DocEntry[], pageId: string) => {
      const from = moveOps.pagePlacement(prev, pageId)
      const to = moveOps.pagePlacement(next, pageId)
      if (!from || !to) return
      pushUndo({ action: ACTIONS.MOVE_PAGE, value: pageId, payload: { pageId, from, to } })
    },
    [pushUndo]
  )

  const movePageInto = useCallback(
    (source: PageRef, targetDocId: string, index: number) => {
      const prev = docsRef.current
      const next = moveOps.movePageInto(prev, source, targetDocId, index)
      if (next !== prev) {
        recordPageMove(prev, next, source.pageId)
        setDocs(next)
      }
      setSelected({ docId: targetDocId, pageId: source.pageId })
    },
    [recordPageMove]
  )

  const movePageToNewDoc = useCallback(
    (source: PageRef, docIndex: number) => {
      const prev = docsRef.current
      const newDocId = crypto.randomUUID()
      const next = moveOps.movePageToNewDoc(prev, source, docIndex, newDocId)
      if (next === prev) return
      recordPageMove(prev, next, source.pageId)
      setDocs(next)
      setSelected({ docId: newDocId, pageId: source.pageId })
    },
    [recordPageMove]
  )

  const placePageAt = useCallback((pageId: string, at: PagePlacement) => {
    const prev = docsRef.current
    const next = moveOps.placePage(prev, pageId, at)
    if (next === prev) return
    setDocs(next)
    setSelected({ docId: at.docId, pageId })
  }, [])

  const replacePageSource = useCallback(
    (
      pageId: string,
      source: PdfSource,
      pageIndex: number,
      options: ReplacePageSourcesOptions = {}
    ) => {
      const page = docsRef.current.flatMap((d) => d.pages).find((p) => p.id === pageId)
      if (!page) return
      pushUndo({
        action: ACTIONS.PAGE_SOURCE,
        value: pageId,
        payload: {
          pageId,
          before: { source: page.source, pageIndex: page.pageIndex },
          after: { source, pageIndex }
        }
      })
      setDocs((prev) => pageOps.swapPageSource(prev, pageId, { source, pageIndex }))
      if (options.emitMutation !== false) {
        mutations?.emit({ pageIds: [pageId], origin: options.origin ?? 'manual' })
      }
    },
    [pushUndo, mutations]
  )

  const applyPageSource = useCallback(
    (entry: PageSourceUndoEntry, direction: 'undo' | 'redo') => {
      const swap = direction === 'undo' ? entry.payload.before : entry.payload.after
      setDocs((prev) => pageOps.swapPageSource(prev, entry.payload.pageId, swap))
      mutations?.emit({ pageIds: [entry.payload.pageId], origin: direction })
    },
    [mutations]
  )

  const replacePageSources = useCallback(
    (replacements: readonly PageSourceBatchSwap[], options?: ReplacePageSourcesOptions) => {
      const current = docsRef.current
      return replacePageSourcesAtomically(
        current,
        replacements,
        pushUndo,
        (next) => {
          docsRef.current = next
          setDocs(next)
        },
        mutations,
        options
      )
    },
    [pushUndo, mutations]
  )

  const applyPageSourceBatch = useCallback(
    (entry: PageSourceBatchUndoEntry, direction: 'undo' | 'redo') => {
      const current = docsRef.current
      applyPageSourceBatchAtomically(
        current,
        entry,
        direction,
        (next) => {
          docsRef.current = next
          setDocs(next)
        },
        mutations
      )
    },
    [mutations]
  )

  const spliceDocsAfter = useCallback((anchorDocId: string | null, newDocs: DocEntry[]) => {
    if (newDocs.length === 0) return
    setDocs((prev) => docOps.spliceDocsAfter(prev, anchorDocId, newDocs))
    const last = newDocs[newDocs.length - 1]
    setSelected({ docId: last.id, pageId: last.pages[last.pages.length - 1].id })
  }, [])

  return {
    docs,
    setDocs,
    docsRef,
    selected,
    setSelected,
    selectPage,
    clearSelection,
    removeDoc,
    renameDoc,
    moveDoc,
    deletePage,
    copySelected,
    pasteAfterSelected,
    insertPagesAfter,
    appendPagesToDoc,
    insertPagesIntoDoc,
    movePageInto,
    movePageToNewDoc,
    placePageAt,
    replacePageSource,
    replacePageSources,
    applyPageSource,
    applyPageSourceBatch,
    spliceDocsAfter
  }
}

export type Collection = ReturnType<typeof useCollection>
