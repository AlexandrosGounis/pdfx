import type { ToolbarModule } from './toolbar-types'
import type { AiProviderModule, FeatureModule, HeaderAction, WorkspaceModule } from './types'

const modules: FeatureModule[] = []

export function registerFeatureModules(next: FeatureModule[]): void {
  modules.push(...next)
}

export function registeredHeaderActions(): HeaderAction[] {
  return modules.flatMap((module) => module.headerActions ?? [])
}

export function registeredAiProvider(): AiProviderModule | undefined {
  return modules.find((module) => module.aiProvider)?.aiProvider
}

export function registeredWorkspaceModules(): WorkspaceModule[] {
  return modules.flatMap((module) => (module.workspace ? [module.workspace] : []))
}

export function registeredToolbar(): ToolbarModule {
  return {
    leadingAction: modules.find((module) => module.toolbar?.leadingAction)?.toolbar?.leadingAction,
    hidesStarLink: modules.some((module) => module.toolbar?.hidesStarLink)
  }
}
