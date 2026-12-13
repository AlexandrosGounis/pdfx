import { useEffect, useMemo, useRef } from 'react'
import { registeredWorkspaceModules } from './registry'
import type { WorkspaceBridge } from './types'

export function useFeatureWorkspace(bridge: WorkspaceBridge, changeKeys: unknown[]): void {
  const latest = useRef(bridge)
  latest.current = bridge

  const stable = useMemo<WorkspaceBridge>(
    () => ({
      snapshotPdfx: (title) => latest.current.snapshotPdfx(title),
      addFiles: (files) => latest.current.addFiles(files),
      listDocuments: () => latest.current.listDocuments(),
      readLayout: () => latest.current.readLayout(),
      arrangePages: (layout) => latest.current.arrangePages(layout),
      replaceFiles: (files) => latest.current.replaceFiles(files),
      readAnnotations: () => latest.current.readAnnotations(),
      showAnnotations: (annotations) => latest.current.showAnnotations(annotations),
      readPageSources: () => latest.current.readPageSources(),
      showToast: (message) => latest.current.showToast(message)
    }),
    []
  )

  useEffect(() => {
    const cleanups = registeredWorkspaceModules().map((module) => module.onReady?.(stable))
    return () => cleanups.forEach((cleanup) => cleanup?.())
  }, [stable])

  const changeSignal = useMemo(() => ({}), changeKeys) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    for (const module of registeredWorkspaceModules()) module.onChange?.(stable)
  }, [stable, changeSignal])
}
