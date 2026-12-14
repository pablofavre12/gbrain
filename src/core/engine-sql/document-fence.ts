import { sqlFragment } from './fragment.ts';

export interface DocumentPublicationFence {
  sourceId: string;
  slug: string;
  documentId: string;
  versionSequence: number;
  versionHash: string;
  aclGeneration: number | null;
}

export function documentPublicationFence(fence: DocumentPublicationFence, retired: boolean) {
  return sqlFragment`
    INSERT INTO document_publication_fences
      (source_id, document_id, slug, version_sequence, version_hash, acl_generation, retired)
    VALUES (${fence.sourceId}, ${fence.documentId}, ${fence.slug}, ${fence.versionSequence},
      ${fence.versionHash}, ${fence.aclGeneration}, ${retired})
    ON CONFLICT (source_id, document_id) DO UPDATE SET
      version_sequence = EXCLUDED.version_sequence,
      version_hash = EXCLUDED.version_hash,
      acl_generation = EXCLUDED.acl_generation,
      retired = EXCLUDED.retired
    WHERE document_publication_fences.slug = EXCLUDED.slug
      AND (document_publication_fences.acl_generation IS NULL OR EXCLUDED.acl_generation IS NOT NULL)
      AND (
        EXCLUDED.version_sequence > document_publication_fences.version_sequence
        OR (EXCLUDED.version_sequence = document_publication_fences.version_sequence
          AND EXCLUDED.version_hash = document_publication_fences.version_hash
          AND COALESCE(EXCLUDED.acl_generation, -1) >= COALESCE(document_publication_fences.acl_generation, -1)
          AND (EXCLUDED.retired OR NOT document_publication_fences.retired))
      )
    RETURNING document_id
  `;
}
