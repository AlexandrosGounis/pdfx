import { useCallback } from 'react'
import { importIntoDocs } from '../pdfx/source'
import { dedupeNames } from '../app/names'
import { arrangeDocs, readWorkspaceLayout, relocateSelection } from './workspace-layout'
import type { Collection } from '../app/useCollection'
import type { IncomingFile } from '../app/types'
import type { DocEntry } from '../types'
import type { WorkspaceBridge, WorkspaceLayoutDocument } from './types'

type LayoutBridge = Pick<WorkspaceBridge, 'readLayout' | 'arrangePages' | 'replaceFiles'>

export function useWorkspaceLayout(collection: Collection): LayoutBridge {
  const { docsRef, setDocs, setSelected } = collection

  const readLayout = useCallback(() => readWorkspaceLayout(docsRef.current), [docsRef])

  const showDocs = useCallback(
    (docs: DocEntry[]) => {
      docsRef.current = docs
      setDocs(docs)
      setSelected((selected) => relocateSelection(docs, selected))
    },
    [docsRef, setDocs, setSelected]
  )

  const arrangePages = useCallback(
    (layout: WorkspaceLayoutDocument[]) => showDocs(arrangeDocs(docsRef.current, layout)),
    [docsRef, showDocs]
  )

  const replaceFiles = useCallback(
    async (files: IncomingFile[]) => {
      const docs: DocEntry[] = []
      for (const file of files) {
        docs.push(...dedupeNames(docs, await importIntoDocs(file.name, file.data)))
      }
      showDocs(docs)
    },
    [showDocs]
  )

  return { readLayout, arrangePages, replaceFiles }
}
