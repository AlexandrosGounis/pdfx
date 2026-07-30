import type { TranslationArtifactKind } from '../../../preload'
import type { TranslationJobManifest } from './types'

function api(): NonNullable<typeof window.api.translationJobs> {
  if (!window.api.translationJobs) {
    throw new Error('Durable translation jobs are unavailable on this platform')
  }
  return window.api.translationJobs
}

export const translationJobStore = {
  writeManifest(manifest: TranslationJobManifest): Promise<void> {
    return api().writeManifest(manifest)
  },

  readManifest(jobId: string): Promise<TranslationJobManifest | null> {
    return api().readManifest(jobId)
  },

  writeArtifact(
    jobId: string,
    hash: string,
    kind: TranslationArtifactKind,
    bytes: Uint8Array
  ): Promise<void> {
    return api().writeArtifact(jobId, hash, kind, bytes)
  },

  readArtifact(
    jobId: string,
    hash: string,
    kind: TranslationArtifactKind
  ): Promise<Uint8Array | null> {
    return api().readArtifact(jobId, hash, kind)
  },

  listRecoverable(): Promise<TranslationJobManifest[]> {
    return api().listRecoverable()
  },

  delete(jobId: string): Promise<void> {
    return api().delete(jobId)
  }
}
