/**
 * #5525 read-side containment: extracted atoms and synthesized concepts with
 * no `visibility` field fail closed for remote readers. An explicit value wins,
 * ordinary pages keep "absent means world", and trusted local readers see all.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import { isPrivatePage, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { authorizePageVisibility } from '../src/core/persistence/page-visibility.ts';
import type { WriteAuthority } from '../src/core/persistence/model.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { publishClassicConcept } from '../src/core/cycle/concept-publication.ts';
import { runPhaseSynthesizeConcepts } from '../src/core/cycle/synthesize-concepts.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;

const pages = [
  ['atoms/transcript-origin', 'atom', 'quokka transcript atom body', { source_path: '/sessions/example.jsonl' }],
  ['atoms/private-origin', 'atom', 'quokka private page atom body', { source_slug: 'notes/private-origin' }],
  ['atoms/world-origin', 'atom', 'quokka world atom body', { source_slug: 'notes/world-origin', visibility: 'world' }],
  ['concepts/unstamped', 'concept', 'quokka synthesized concept body', { synthesized_by: 'synthesize_concepts-v0.41' }],
  ['concepts/stamped-world', 'concept', 'quokka stamped concept body', { synthesized_by: 'synthesize_concepts-v0.41', visibility: 'world' }],
  ['notes/ordinary-concept', 'concept', 'quokka ordinary concept body', {}],
  ['notes/ordinary-note', 'note', 'quokka ordinary note body', {}],
] as const;
const hidden = ['atoms/transcript-origin', 'atoms/private-origin', 'concepts/unstamped'];
const visible = ['atoms/world-origin', 'concepts/stamped-world', 'notes/ordinary-concept', 'notes/ordinary-note'];

beforeAll(async () => {
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({}); await engine.initSchema(); engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine); closePostgres = pg.close;
  }
  for (const engine of engines) {
    // A public derived fixture has a live origin; missing origins fail closed.
    await engine.putPage('notes/world-origin', { type: 'note', title: 'World origin', compiled_truth: 'Public origin' });
    for (const [slug, type, body, frontmatter] of pages) {
      const result = await importFromContent(engine, slug, serializeMarkdown(frontmatter, body, '', { type, title: slug, tags: [] }),
        { noEmbed: true, forceRechunk: true });
      expect(result.status).toBe('imported');
    }
    // Fixtures claiming public derivation need the stable input identity written by extractors.
    await engine.executeRaw(`INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id)
      SELECT 'pages',a.id::text,'pages',p.id::text,'default' FROM pages a,pages p
      WHERE a.source_id='default' AND p.source_id='default' AND p.slug='notes/world-origin'
        AND a.slug IN ('atoms/world-origin','concepts/stamped-world')`);
  }
}, 120_000);

afterAll(async () => {
  for (const engine of engines) if (engine.kind === 'pglite') await engine.disconnect();
  await closePostgres?.();
});

const ctx = (engine: BrainEngine, remote: boolean) => ({ engine, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} },
  dryRun: false, remote, sourceId: 'default' }) as never;

describe('#5525 derived pages without visibility are private to remote readers', () => {
  // Value: protects=concept permissions stay bound to the atom identities used in the prompt;
  // fails_when=a replacement with the same slug authorizes the deleted atom's narrative;
  // why_new=read-side recreation tests do not replace a member during synthesis;
  // seam=external chat response; no_claim=provider behavior or managed publication transport.
  test('synthesis retains the original member identity when its slug is recreated during chat', async () => {
    for (const engine of engines) {
      const origin = await engine.putPage('notes/synthesis-input', { type: 'note', title: 'Synthetic source', compiled_truth: 'Public source' });
      let originalId = 0;
      for (let i = 0; i < 5; i++) {
        const atom = await engine.putPage(`atoms/synthesis-${i}`, { type: 'atom', title: `Synthetic member ${i}`, compiled_truth: i === 0 ? 'Restricted original narrative' : 'Public member',
          ...(i === 0 ? { acl_subject_ids: ['user:owner'] } : {}),
          frontmatter: { concepts: ['identity-race'], source_slug: origin.slug, visibility: 'world' } });
        await recordDerivationInputs(engine, { table: 'pages', id: atom.id, sourceId: 'default' }, [{ table: 'pages', id: origin.id }]);
        if (i === 0) originalId = atom.id;
      }
      let calls = 0;
      await runPhaseSynthesizeConcepts(engine, { sourceId: 'default', _chat: async options => {
        calls++;
        expect(JSON.stringify(options.messages)).toContain('Restricted original narrative');
        await engine.executeRaw('DELETE FROM pages WHERE id=$1', [originalId]);
        const replacement = await engine.putPage('atoms/synthesis-0', { type: 'atom', title: 'Public replacement', compiled_truth: 'Public replacement body',
          frontmatter: { concepts: ['identity-race'], source_slug: origin.slug, visibility: 'world' } });
        expect(replacement.id).not.toBe(originalId);
        await recordDerivationInputs(engine, { table: 'pages', id: replacement.id, sourceId: 'default' }, [{ table: 'pages', id: origin.id }]);
        return { text: 'Restricted original narrative', blocks: [{ type: 'text', text: 'Restricted original narrative' }], stopReason: 'end',
          usage: { input_tokens: 100, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: options.model!, providerId: 'test' };
      } });
      expect(calls).toBe(1);
      const read = { sourceId: 'default', excludePrivate: false, aclSubjectIds: [] };
      expect((await engine.getPage('atoms/synthesis-0', read))?.compiled_truth).toBe('Public replacement body');
      expect((await engine.getPage('concepts/identity-race'))?.compiled_truth).toContain('Restricted original narrative');
      expect(await engine.getPage('concepts/identity-race', read)).toBeNull();
      expect(await engine.getPage('concepts/identity-race', { ...read, aclSubjectIds: ['user:owner'] })).toBeNull();
    }
  });

  // Value: protects=regenerated concepts never expose restricted material through old public bindings;
  // fails_when=the narrative commits before its new derivation inputs;
  // why_new=steady-state ACL checks cannot observe the publication boundary;
  // seam=the real importer returns or throws immediately after its commit; no_claim=process crash recovery.
  for (const interrupted of [false, true]) test(`concept republication commits its input ACLs with its body (interrupted=${interrupted})`, async () => {
    for (const engine of engines) {
      const suffix = interrupted ? 'interrupted' : 'complete';
      const origin = await engine.putPage(`notes/republication-public-${suffix}`, { type: 'note', title: 'Public input', compiled_truth: 'Public material' });
      const restricted = await engine.putPage(`notes/republication-restricted-${suffix}`, { type: 'note', title: 'Restricted input', compiled_truth: 'Restricted material', acl_subject_ids: ['user:owner'] });
      const slug = `concepts/republication-${suffix}`;
      const frontmatter = { synthesized_by: 'synthesize_concepts-v0.41', visibility: 'world' };
      await importFromContent(engine, slug, serializeMarkdown(frontmatter, 'Public narrative', '', { type: 'concept', title: suffix, tags: [] }), { noEmbed: true });
      const page = (await engine.getPage(slug))!;
      await recordDerivationInputs(engine, { table: 'pages', id: page.id, sourceId: 'default' }, [{ table: 'pages', id: origin.id }]);
      const outsider = { sourceId: 'default', aclSubjectIds: [], excludePrivate: false };
      expect((await engine.getPage(slug, outsider))?.compiled_truth).toBe('Public narrative');
      let afterImport: unknown;
      const publication = publishClassicConcept(engine, slug, 'default', { ...frontmatter, visibility: 'private' }, 'Restricted narrative', 'Public narrative', {
        writeThrough: false, members: [restricted.slug],
        // The publication lowers the page's access inside the import's transaction, before it commits.
        importPage: async (markdown, tx) => {
          const writer = tx ?? engine;
          const result = await importFromContent(writer, slug, markdown, { noEmbed: true });
          afterImport = await writer.getPage(slug, outsider);
          if (interrupted) throw new Error('Synthetic interruption after import');
          return result;
        },
      });
      if (interrupted) await expect(publication).rejects.toThrow('Synthetic interruption after import');
      else await publication;
      expect(afterImport).toBeNull();
      if (interrupted) {
        // The rollback keeps the previous public narrative for every reader.
        expect((await engine.getPage(slug, outsider))?.compiled_truth).toBe('Public narrative');
        expect((await engine.getPage(slug, { ...outsider, aclSubjectIds: ['user:owner'] }))?.compiled_truth).toBe('Public narrative');
      } else {
        expect(await engine.getPage(slug, outsider)).toBeNull();
        expect((await engine.getPage(slug, { ...outsider, aclSubjectIds: ['user:owner'] }))?.compiled_truth).toBe('Restricted narrative');
        expect((await engine.getPage(slug))?.compiled_truth).toBe('Restricted narrative');
      }
    }
  });

  test('row-side rule matches the SQL rule', () => {
    for (const [, type, , frontmatter] of pages) {
      const slug = pages.find(p => p[3] === frontmatter)![0];
      expect(isPrivatePage({ type, frontmatter })).toBe(hidden.includes(slug));
    }
    expect(isPrivatePage({ type: 'note', frontmatter: { visibility: 'private' } })).toBe(true);
  });

  test('remote list_pages omits unstamped atoms and concepts; local lists them', async () => {
    for (const engine of engines) {
      __resetPrivateVisibilityCacheForTests();
      const remote = ((await operationsByName.list_pages.handler(ctx(engine, true), { limit: 100 })) as Array<{ slug: string }>).map(r => r.slug);
      for (const slug of hidden) expect(remote).not.toContain(slug);
      for (const slug of visible) expect(remote).toContain(slug);
      const local = ((await operationsByName.list_pages.handler(ctx(engine, false), { limit: 100 })) as Array<{ slug: string }>).map(r => r.slug);
      for (const slug of [...hidden, ...visible]) expect(local).toContain(slug);
    }
  });

  test('remote get_page refuses unstamped atoms and concepts; local reads them', async () => {
    for (const engine of engines) {
      __resetPrivateVisibilityCacheForTests();
      for (const slug of hidden) {
        await expect(operationsByName.get_page.handler(ctx(engine, true), { slug })).rejects.toThrow(/Page not found/);
        expect(((await operationsByName.get_page.handler(ctx(engine, false), { slug })) as { slug: string }).slug).toBe(slug);
      }
      for (const slug of visible) expect(((await operationsByName.get_page.handler(ctx(engine, true), { slug })) as { slug: string }).slug).toBe(slug);
    }
  });

  test('remote search omits unstamped atoms and concepts; local finds them', async () => {
    for (const engine of engines) {
      __resetPrivateVisibilityCacheForTests();
      const slugs = async (remote: boolean) => ((await operationsByName.search.handler(ctx(engine, remote), { query: 'quokka', limit: 50 })) as
        Array<{ slug: string }>).map(r => r.slug);
      const remote = await slugs(true);
      for (const slug of hidden) expect(remote).not.toContain(slug);
      for (const slug of visible) expect(remote).toContain(slug);
      const local = await slugs(false);
      for (const slug of hidden) expect(local).toContain(slug);
    }
  });

  // Value: protects=publication retains derived origin ACLs when remote private pages are explicitly visible;
  // fails_when=privacy opt-out bypasses origin authorization or a publication recheck uses a stale grant;
  // why_new=the existing publication fixture only exercises missing visibility with private-page filtering enabled;
  // seam=none; no_claim=full write transaction atomicity or authenticated remote transport.
  test('remote publication rechecks treat unstamped derived pages as private', async () => {
    for (const engine of engines) {
      const authority = { remote: true, sourceId: 'default', excludePrivate: true } as unknown as WriteAuthority;
      for (const slug of hidden) await expect(authorizePageVisibility(engine, authority, slug)).rejects.toMatchObject({ code: 'page_not_found' });
      for (const slug of visible) await authorizePageVisibility(engine, authority, slug);
      const origin = await engine.putPage('notes/publication-origin', { type: 'note', title: 'Publication origin', compiled_truth: 'Synthetic source', acl_subject_ids: ['user:owner'] });
      const atom = await engine.putPage('atoms/publication', { type: 'atom', title: 'Publication atom', compiled_truth: 'Unchanged synthetic output', frontmatter: { source_slug: origin.slug, visibility: 'world' } });
      await recordDerivationInputs(engine, { table: 'pages', id: atom.id, sourceId: 'default' }, [{ table: 'pages', id: origin.id }]);
      const previous = await engine.getConfig('search.remote_private_pages');
      await engine.setConfig('search.remote_private_pages', 'visible');
      const remote = (subjects: string[]) => ({ remote: true, sourceId: 'default', excludePrivate: false, aclSubjectIds: subjects }) as unknown as WriteAuthority;
      try {
        await authorizePageVisibility(engine, remote(['user:owner']), atom.slug);
        for (const subjects of [[], ['user:outsider']]) {
          await expect(authorizePageVisibility(engine, remote(subjects), atom.slug)).rejects.toMatchObject({ code: 'page_not_found' });
        }
        await engine.executeRaw('UPDATE pages SET acl_subject_ids=$1::text[] WHERE id=$2', [['user:outsider'], origin.id]);
        await expect(authorizePageVisibility(engine, remote(['user:owner']), atom.slug)).rejects.toMatchObject({ code: 'page_not_found' });
        await authorizePageVisibility(engine, remote(['user:outsider']), atom.slug);
        await authorizePageVisibility(engine, { ...remote([]), remote: false }, atom.slug);
        expect((await engine.getPage(atom.slug))?.compiled_truth).toBe('Unchanged synthetic output');
      } finally {
        if (previous === null) await engine.unsetConfig('search.remote_private_pages');
        else await engine.setConfig('search.remote_private_pages', previous);
      }
    }
  });
});
