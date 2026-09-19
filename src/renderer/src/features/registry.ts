import type { AiProviderModule, FeatureModule, HeaderAction, WorkspaceModule } from './types'

const modules: FeatureModule[] = []

export function registerFeatureModules(next: FeatureModule[]): void {
  modules.push(...next)
}

export function registeredHeaderActions(): HeaderAction[] {
  return modules.flatMap((module) => module.headerActions ?? [])
}

/** The first registered AI provider wins; `undefined` keeps the built-in setup. */
export function registeredAiProvider(): AiProviderModule | undefined {
  return modules.find((module) => module.aiProvider)?.aiProvider
}

export function registeredWorkspaceModules(): WorkspaceModule[] {
  return modules.flatMap((module) => (module.workspace ? [module.workspace] : []))
}
