import type { ReactNode } from 'react'

export interface ToolbarLeadingAction {
  label: string
  title?: string
  icon?: ReactNode
  onTrigger: () => void
}

export interface ToolbarModule {
  leadingAction?: ToolbarLeadingAction
  hidesStarLink?: boolean
}
