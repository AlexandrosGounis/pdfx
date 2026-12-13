import type { ReactElement, ReactNode } from 'react'
import type { LanguageModel } from 'ai'
import type { AiConfig } from '../ai/provider'
import type { IncomingFile } from '../app/types'
import type { MarkMap } from '../edit/types'
import type { ElementMap } from '../elements/types'
import type { FormValuesBySource } from '../forms/types'
import type { ToolbarModule } from './toolbar-types'

export interface HeaderAction {
  id: string
  label: string
  title?: string
  icon?: ReactNode
  onTrigger: () => void
  render?: (button: ReactElement) => ReactNode
}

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

export interface WorkspaceBridge {
  snapshotPdfx: (title: string) => Promise<Uint8Array>
  addFiles: (files: IncomingFile[]) => Promise<void>
  listDocuments: () => WorkspaceDocument[]
  readLayout: () => WorkspaceLayoutDocument[]
  arrangePages: (layout: WorkspaceLayoutDocument[]) => void
  replaceFiles: (files: IncomingFile[]) => Promise<void>
  readAnnotations: () => WorkspaceAnnotations
  showAnnotations: (annotations: WorkspaceAnnotations) => void
  readPageSources: () => Record<string, string>
  showToast: (message: string) => void
}

export interface WorkspaceModule {
  onReady?: (bridge: WorkspaceBridge) => void | (() => void)
  onChange?: (bridge: WorkspaceBridge) => void
}

export interface FeatureModule {
  id: string
  headerActions?: HeaderAction[]
  aiProvider?: AiProviderModule
  workspace?: WorkspaceModule
  toolbar?: ToolbarModule
}
