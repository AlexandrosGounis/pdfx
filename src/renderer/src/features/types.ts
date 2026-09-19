import type { ReactNode } from 'react'
import type { LanguageModel } from 'ai'
import type { AiConfig } from '../ai/provider'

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

export interface FeatureModule {
  id: string
  headerActions?: HeaderAction[]
  aiProvider?: AiProviderModule
}
