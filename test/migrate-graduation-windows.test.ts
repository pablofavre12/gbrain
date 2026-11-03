/**
 * On Windows, PGLite -> Postgres keeps the legacy copier for history-free
 * brains and refuses brains with write history with
 * graduation_unsupported_platform, before the legacy copier's own refusals.
 * Other platforms and other directions are untouched.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { assertLegacyEngineMigration } from '../src/core/persistence/maintenance.ts';
import { assertWindowsGraduationPlatform, runMigrateEngine } from '../src/commands/migrate-engine.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' });
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

describe('Windows engine migration routing', () => {
  test('a history-free PGLite brain passes on win32 (legacy copier proceeds)', async () => {
    await assertWindowsGraduationPlatform(engine as unknown as BrainEngine, { targetEngine: 'postgres' }, 'win32');
  });

  test('a brain with write history is refused with graduation_unsupported_platform on win32 only', async () => {
    const withHistory = {
      kind: 'pglite',
      executeRaw: async (sql: string) => (sql.includes('to_regclass') ? [{ name: 'persistence_requests' }] : [{ present: true }]),
    } as unknown as BrainEngine;
    let code: string | undefined;
    try { await assertWindowsGraduationPlatform(withHistory, { targetEngine: 'postgres' }, 'win32'); } catch (e) { code = (e as { code?: string }).code; }
    expect(code).toBe('graduation_unsupported_platform');
    await assertWindowsGraduationPlatform(withHistory, { targetEngine: 'postgres' }, 'linux');
    await assertWindowsGraduationPlatform(withHistory, { targetEngine: 'pglite' }, 'win32');
  });

  test.each([
    ['document_publication_fences',
      "INSERT INTO document_publication_fences VALUES ('default','retired-doc','old-slug',1,repeat('a',64),0,true)",
      "DELETE FROM document_publication_fences WHERE document_id='retired-doc'"],
    ['page_purges',
      "INSERT INTO page_purges(source_id,content_hash,slug) VALUES ('default','synthetic-hash','purged-slug')",
      "DELETE FROM page_purges WHERE content_hash='synthetic-hash'"],
    ['pages.acl_subject_ids',
      "INSERT INTO pages(source_id,slug,type,title,acl_subject_ids) VALUES ('default','legacy-acl','note','Legacy ACL',ARRAY['reader'])",
      "DELETE FROM pages WHERE slug='legacy-acl'"],
    ['derivation_inputs',
      "INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id) VALUES ('pages','2','pages','1')",
      "DELETE FROM derivation_inputs WHERE derived_table='pages' AND derived_id='2'"],
  ])('legacy migration refuses to discard %s', async (state, seed, cleanup) => {
    await engine.executeRaw(seed);
    try {
      await expect(assertLegacyEngineMigration(engine))
        .rejects.toMatchObject({ code: 'writer_coordinator_required', why: expect.stringContaining(state) });
      await expect(runMigrateEngine(engine, ['--to', 'postgres', '--url', 'postgresql://user@localhost:1/never']))
        .rejects.toMatchObject({ code: 'writer_coordinator_required', why: expect.stringContaining(state) });
      await expect(assertWindowsGraduationPlatform(engine, { targetEngine: 'postgres' }, 'win32'))
        .rejects.toMatchObject({ code: 'graduation_unsupported_platform' });
    } finally {
      await engine.executeRaw(cleanup);
    }
  });
});
