import type { PdfxApi, TranslationArtifactKind } from './index'

declare global {
  interface Window {
    api: PdfxApi
  }
}

export type { TranslationArtifactKind }
export {}
