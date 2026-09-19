import type { ReactNode } from 'react'
import type { LanguageModel } from 'ai'
import type { AiConfig } from '../ai/provider'
import type { IncomingFile } from '../app/types'

export interface HeaderAction {
  id: string
  label: string
  title?: string
  icon?: ReactNode
  onTrigger: () => void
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

/** What a module may do with the open collection; methods always act on the current state. */
export interface WorkspaceBridge {
  /** The whole collection as one PDFX file, exactly as "Export PDFX" writes it. */
  snapshotPdfx: (title: string) => Promise<Uint8Array>
  /** Opens files into the collection, as if dropped onto the canvas. */
  addFiles: (files: IncomingFile[]) => Promise<void>
  listDocuments: () => WorkspaceDocument[]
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
