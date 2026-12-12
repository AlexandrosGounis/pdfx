import type { PageRef } from '../app/types'
import type { DocEntry, PageEntry } from '../types'
import type { WorkspaceLayoutDocument } from './types'

export function readWorkspaceLayout(docs: DocEntry[]): WorkspaceLayoutDocument[] {
  return docs.map((doc) => ({
    id: doc.id,
    name: doc.name,
    pageIds: doc.pages.map((page) => page.id)
  }))
}

export function arrangeDocs(docs: DocEntry[], layout: WorkspaceLayoutDocument[]): DocEntry[] {
  const pagesById = new Map<string, PageEntry>(
    docs.flatMap((doc) => doc.pages).map((page) => [page.id, page])
  )
  return layout
    .map((document) => ({
      id: document.id,
      name: document.name,
      pages: document.pageIds.flatMap((pageId) => pagesById.get(pageId) ?? [])
    }))
    .filter((doc) => doc.pages.length > 0)
}

export function relocateSelection(docs: DocEntry[], selected: PageRef | null): PageRef | null {
  if (!selected) return null
  const owner = docs.find((doc) => doc.pages.some((page) => page.id === selected.pageId))
  return owner ? { docId: owner.id, pageId: selected.pageId } : null
}
