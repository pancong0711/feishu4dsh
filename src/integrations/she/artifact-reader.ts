/**
 * Shared SHE artifact byte reader for platform adapters.
 *
 * Feishu and DingTalk SHE gateways both need the same lazy lookup of the
 * active client's `downloadArtifact` and the same fail-closed error when the
 * client is unavailable. Keeping that in one place prevents the platform
 * adapters from drifting on outbound file delivery semantics.
 * @module feishu4dsh/integrations/she/artifact-reader
 */

import type { ArtifactRef } from '@she/protocol'

/** Minimal client slice needed to download an artifact. */
export interface SheArtifactDownloadClient {
  downloadArtifact?(artifactId: string, signal?: AbortSignal): Promise<{
    readonly bytes: Uint8Array
    readonly contentType?: string
    readonly contentDisposition?: string
  }>
}

/** Bytes and optional content type handed to a platform render port. */
export interface SheArtifactBytes {
  readonly bytes: Uint8Array
  readonly contentType?: string
}

/**
 * Build a lazy artifact reader around a client accessor.
 *
 * The accessor is evaluated per request so gateways can replace/clear their
 * active client across reconnects. A missing client or missing method throws
 * rather than silently degrading to a fake file receipt.
 */
export function createSheArtifactReader(
  clientOf: () => SheArtifactDownloadClient | undefined,
): (artifact: ArtifactRef, signal?: AbortSignal) => Promise<SheArtifactBytes> {
  return async (artifact, signal) => {
    const client = clientOf()
    if (client?.downloadArtifact === undefined) {
      throw new Error('SHE client does not expose artifact download')
    }
    const downloaded = await client.downloadArtifact(artifact.id, signal)
    return {
      bytes: downloaded.bytes,
      ...(downloaded.contentType === undefined ? {} : { contentType: downloaded.contentType }),
    }
  }
}
