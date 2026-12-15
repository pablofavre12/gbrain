import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { countPendingProjectionPages, projectionRebuildProgress } from '../src/core/engine-sql/retrieval-coverage.ts';
import { probeProjectionReadiness } from '../src/core/search/projection-readiness.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const engines: BrainEngine[] = [];
let closePg: (() => Promise<void>) | undefined;
beforeAll(async () => {
  for (const backend of testBackends()) {
    if (backend === 'postgres') { const fixture = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engines.push(fixture.engine); closePg = fixture.close; }
    else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engines.push(e); }
  }
  for (const e of engines) {
    await e.putPage('notes/pending', { type: 'note', title: 'Pending', compiled_truth: 'cedar', acl_subject_ids: ['user:owner'] });
    await e.executeRaw("UPDATE pages SET text_projection_revision = NULL WHERE slug = 'notes/pending'");
  }
}, 120000);
afterAll(async () => { for (const e of engines) if (e.kind === 'pglite') await e.disconnect(); await closePg?.(); });

const scope = (user: string) => ({ sourceIds: ['default'], aclSubjectIds: [`user:${user}`], excludePrivate: false });
const relevance = { all: true, types: [], patterns: [], pageIds: [], exactTopPageId: null, imageArm: false };

test('readiness reads bind the reader ACL: a pending page counts only for a reader who can see it', async () => {
  for (const e of engines) {
    expect((await probeProjectionReadiness(e, scope('owner'))).status).toBe('projection_pending');
    expect((await probeProjectionReadiness(e, scope('outsider'))).status).toBe('ready');
    const raw = ((sql: string, params?: unknown[]) => e.executeRaw(sql, params)) as Parameters<typeof countPendingProjectionPages>[0];
    expect((await countPendingProjectionPages(raw, scope('owner'), relevance))?.total).toBe(1);
    expect((await countPendingProjectionPages(raw, scope('outsider'), relevance))?.total).toBe(0);
    await projectionRebuildProgress(raw, scope('owner'));
  }
});
