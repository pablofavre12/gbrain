import type { Migration } from './types.ts';

export const v9011: Migration = {
  version: 9011,
  name: 'document_acl_generation',
  idempotent: true,
  sql: `
    ALTER TABLE pages ADD COLUMN IF NOT EXISTS document_acl_generation BIGINT;
    ALTER TABLE pages DROP CONSTRAINT IF EXISTS pages_document_acl_generation_check;
    ALTER TABLE pages ADD CONSTRAINT pages_document_acl_generation_check CHECK (
      document_acl_generation IS NULL OR (
        document_acl_generation >= 0 AND document_acl_generation <= 9007199254740991
        AND document_id IS NOT NULL AND document_version_sequence IS NOT NULL
        AND document_version_hash IS NOT NULL AND acl_subject_ids IS NOT NULL)
    );
    ALTER TABLE page_write_proposals ADD COLUMN IF NOT EXISTS document_acl_generation BIGINT;
    ALTER TABLE page_write_proposals DROP CONSTRAINT IF EXISTS page_write_proposals_document_acl_generation_check;
    ALTER TABLE page_write_proposals ADD CONSTRAINT page_write_proposals_document_acl_generation_check CHECK (
      document_acl_generation IS NULL OR (
        document_acl_generation >= 0 AND document_acl_generation <= 9007199254740991
        AND document_id IS NOT NULL AND document_version_sequence IS NOT NULL
        AND document_version_hash IS NOT NULL AND allowed_subject_ids IS NOT NULL)
    );
    CREATE TABLE IF NOT EXISTS document_publication_fences (
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      document_id TEXT NOT NULL CHECK (char_length(document_id) BETWEEN 1 AND 200),
      slug TEXT NOT NULL,
      version_sequence BIGINT NOT NULL CHECK (version_sequence BETWEEN 1 AND 9007199254740991),
      version_hash TEXT NOT NULL CHECK (version_hash ~ '^[a-f0-9]{64}$'),
      acl_generation BIGINT CHECK (acl_generation BETWEEN 0 AND 9007199254740991),
      retired BOOLEAN NOT NULL CHECK (NOT retired OR acl_generation IS NOT NULL),
      PRIMARY KEY (source_id, document_id)
    );
    DO $rls$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles pr WHERE pg_has_role(current_user,pr.oid,'USAGE') AND (pr.rolbypassrls OR pr.rolsuper)) THEN
        ALTER TABLE document_publication_fences ENABLE ROW LEVEL SECURITY;
      END IF;
    END $rls$;
  `,
};
