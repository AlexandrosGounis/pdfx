import type { ReactElement, ReactNode } from 'react'
import type { LanguageModel } from 'ai'
import type { AiConfig } from '../ai/provider'
import type { IncomingFile } from '../app/types'
import type { MarkMap } from '../edit/types'
import type { ElementMap } from '../elements/types'
import type { FormValuesBySource } from '../forms/types'

export interface HeaderAction {
  id: string
  label: string
  title?: string
  icon?: ReactNode
  onTrigger: () => void
  /** Wraps the rendered button, e.g. in a menu trigger. Receives the button element. */
  render?: (button: ReactElement) => ReactNode
}

/**
 * Replaces the built-in env-key AI setup. The module decides whether the
 * assistant is available (`resolveConfig().ready`) and builds the model that
 * requests go through — for example a server-side proxy that meters usage.
 */
export interface AiProviderModule {
  resolveConfig: () => AiConfig
  createModel: (config: AiConfig) => LanguageModel
}

export interface WorkspaceDocument {
  id: string
  name: string
  pages: number
}

export interface WorkspaceLayoutDocument {
  id: string
  name: string
  pageIds: string[]
}

export interface WorkspaceAnnotations {
  marks: MarkMap
  elements: ElementMap
  formValues: FormValuesBySource
}

/** What a module may do with the open collection; methods always act on the current state. */
export interface WorkspaceBridge {
  /** The whole collection as one PDFX file, exactly as "Export PDFX" writes it. */
  snapshotPdfx: (title: string) => Promise<Uint8Array>
  /** Opens files into the collection, as if dropped onto the canvas. */
  addFiles: (files: IncomingFile[]) => Promise<void>
  listDocuments: () => WorkspaceDocument[]
  readLayout: () => WorkspaceLayoutDocument[]
  /** Regroups the open pages into these documents; pages left out are closed. */
  arrangePages: (layout: WorkspaceLayoutDocument[]) => void
  /** Swaps the whole collection for these files in one step. */
  replaceFiles: (files: IncomingFile[]) => Promise<void>
  readAnnotations: () => WorkspaceAnnotations
  /** Shows these marks, elements and form values without an undo entry. */
  showAnnotations: (annotations: WorkspaceAnnotations) => void
  /** The source file id behind every open page, keyed by page id. */
  readPageSources: () => Record<string, string>
}

export interface WorkspaceModule {
  /** Runs once after mount; may return a cleanup. */
  onReady?: (bridge: WorkspaceBridge) => void | (() => void)
  /** Runs on every documents / marks / elements / form-values change, including the first render. */
  onChange?: (bridge: WorkspaceBridge) => void
}

export interface FeatureModule {
  id: string
  headerActions?: HeaderAction[]
  aiProvider?: AiProviderModule
  workspace?: WorkspaceModule
}
