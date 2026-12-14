import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { collectFactCandidates } from '../../src/core/search/fact-relevance.ts';
import { resolveEntitiesToPointers } from '../../src/core/context/retrieval-reflex.ts';
import { loadChronicleContext } from '../../src/core/context/chronicle-context.ts';
import { operations, type OperationContext } from '../../src/core/operations.ts';
import { recordDerivationInputs } from '../../src/core/facts/derivation-inputs.ts';

export async function assertForkReviewReadPolicy(engine: BrainEngine): Promise<void> {
  const sourceId='review-acl';
  await engine.executeRaw("INSERT INTO sources(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",[sourceId]);
  const visible=await engine.putPage('people/visible-fixture',{type:'person',title:'Visible Fixture',compiled_truth:'Public rendezvous'}, {sourceId});
  const hidden=await engine.putPage('people/hidden-fixture',{type:'person',title:'Hidden Fixture',compiled_truth:'Secret rendezvous',acl_subject_ids:['user:alice']},{sourceId});
  await engine.setPageAliases(hidden.slug,sourceId,['scarlet fixture']);
  const alice={sourceId,aclSubjectIds:['user:alice']}, bob={sourceId,aclSubjectIds:['user:bob']};
  await engine.executeRaw('UPDATE pages SET emotional_weight=1 WHERE id=$1',[hidden.id]);
  expect((await engine.getRecentSalience({...bob,limit:1})).map(p=>p.slug)).toEqual([visible.slug]);
  expect((await engine.getRecentSalience({...alice,limit:10})).map(p=>p.slug)).toContain(hidden.slug);
  for(const [slug,mark] of [[hidden.slug,'SECRET'],[visible.slug,'PUBLIC']]) {
    await engine.insertFact({fact:`Rendezvous ${mark} coordinates`,entity_slug:slug,source:'fixture',visibility:'world'}, {source_id:sourceId});
  }
  const pool=(aclSubjectIds:string[])=>collectFactCandidates(engine,'rendezvous coordinates',{sourceId,aclSubjectIds,worldOnly:true,excludePrivate:true},null,{depth:{keyword:1,cosine:0,entity:1}});
  expect(JSON.stringify((await pool(bob.aclSubjectIds)).candidates)).toContain('PUBLIC');
  expect(JSON.stringify((await pool(bob.aclSubjectIds)).candidates)).not.toContain('SECRET');
  const ctx=(subject:string):OperationContext=>({engine,config:{engine:engine.kind},logger:{info(){},warn(){},error(){}},remote:true,dryRun:false,sourceId,
    auth:{token:'fixture',clientId:'fixture',scopes:['read'],sourceId,allowedSources:[sourceId],subjectIds:[subject]}});
  const recall=operations.find(o=>o.name==='recall')!;
  const recalled=JSON.stringify(await recall.handler(ctx('user:bob'),{grep:'Rendezvous',limit:1}));
  expect(recalled).toContain('PUBLIC');expect(recalled).not.toContain('SECRET');
  for(const query of ['Hidden Fixture','Scarlet Fixture','Fixture']) {
    const candidates=[{query,display:query}];
    const denied=await resolveEntitiesToPointers(engine,sourceId,candidates,bob);
    expect(JSON.stringify(denied)).not.toContain(hidden.slug);
  }
  expect(JSON.stringify(await resolveEntitiesToPointers(engine,sourceId,[{query:'Scarlet Fixture',display:'Scarlet Fixture'}],alice))).toContain(hidden.slug);
  await engine.mergeOntologyFact({sourceId,entitySlug:visible.slug,dimension:'role',value:'secret role',source:hidden.slug,visibility:'world'});
  await engine.mergeOntologyFact({sourceId,entitySlug:hidden.slug,dimension:'location',value:'secret location',source:visible.slug,visibility:'world'});
  expect(await engine.getOntology(visible.slug,bob)).toEqual([]);
  expect(await engine.getOntology(hidden.slug,bob)).toEqual([]);
  expect(await engine.discoverOntologyDimensions(bob)).toEqual([]);
  expect(await engine.discoverOntologyDimensions(alice)).toHaveLength(2);
  await engine.mergeOntologyFact({sourceId,entitySlug:visible.slug,dimension:'role',value:'public role',source:visible.slug,visibility:'world'});
  await engine.executeRaw('UPDATE facts SET valid_until=NULL WHERE source_id=$1 AND dimension IS NOT NULL',[sourceId]);
  expect(await engine.findOntologyConflicts(bob)).toEqual([]);
  expect(await engine.findOntologyConflicts(alice)).toHaveLength(1);
  expect(JSON.stringify(await loadChronicleContext(engine,{...bob,remote:true,entities:[visible.slug,hidden.slug]}))).not.toContain('secret role');
  // Aggregation must not leak hidden cohorts, even when their count would trigger an anomaly.
  for(let i=0;i<4;i++) for(const secret of [false,true]) {
    const slug=`notes/${secret?'secret':'public'}-${i}`;
    await engine.putPage(slug,{type:'note',title:slug,compiled_truth:'fixture',...(secret?{acl_subject_ids:['user:alice']}: {})},{sourceId});
    await engine.addTag(slug,secret?'secret-cohort':'public-cohort',{sourceId});
  }
  expect(JSON.stringify(await engine.findAnomalies({...bob,sigma:0}))).not.toContain('secret-cohort');
  expect(JSON.stringify(await engine.findAnomalies({...alice,sigma:0}))).toContain('secret-cohort');
  // A live ACL revocation applies to the next call, with no new context/session.
  await engine.executeRaw('UPDATE pages SET acl_subject_ids=ARRAY[\'user:bob\']::text[] WHERE id=$1',[hidden.id]);
  expect(JSON.stringify(await resolveEntitiesToPointers(engine,sourceId,[{query:'Scarlet Fixture',display:'Scarlet Fixture'}],alice))).not.toContain(hidden.slug);
  await assertDerivedReadPolicy(engine);
}

// Value: protects=derived facts, ontology, salience, anomaly cohorts and reflex pointers follow live origin ACLs;
// fails_when=a read surface checks only the derived page ACL or filters after limiting;
// why_new=the existing shared fixture uses direct ACLs, with no derivation inputs;
// seam=synthetic take vectors; no_claim=HTTP authentication, provider embeddings or production corpus performance.
async function assertDerivedReadPolicy(engine: BrainEngine): Promise<void> {
  const sourceId = 'review-derived-acl';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
  const origin = await engine.putPage('notes/origin', { type: 'note', title: 'Origin', compiled_truth: 'Synthetic source', acl_subject_ids: ['user:alice'] }, { sourceId });
  const visible = await engine.putPage('notes/public', { type: 'note', title: 'Public', compiled_truth: 'Public rendezvous' }, { sourceId });
  const derived = await engine.putPage('concepts/derived', { type: 'concept', title: 'Derived Fixture', compiled_truth: 'Derived rendezvous', frontmatter: { visibility: 'world', synthesized_by: 'fixture' } }, { sourceId });
  await recordDerivationInputs(engine, { table: 'pages', id: derived.id, sourceId }, [{ table: 'pages', id: origin.id }]);
  await engine.setPageAliases(derived.slug, sourceId, ['cedar fixture']);
  await engine.executeRaw('UPDATE pages SET emotional_weight=1 WHERE id=$1', [derived.id]);
  for (const [slug, marker] of [[derived.slug, 'DERIVEDSECRET'], [visible.slug, 'PUBLICCONTROL']]) {
    await engine.insertFact({ fact: `Rendezvous ${marker} coordinates`, entity_slug: slug, source: 'fixture', visibility: 'world' }, { source_id: sourceId });
  }
  await engine.mergeOntologyFact({ sourceId, entitySlug: visible.slug, dimension: 'role', value: 'DERIVEDROLE', source: derived.slug, visibility: 'world' });
  await engine.mergeOntologyFact({ sourceId, entitySlug: derived.slug, dimension: 'location', value: 'DERIVEDLOCATION', source: visible.slug, visibility: 'world' });
  await engine.mergeOntologyFact({ sourceId, entitySlug: visible.slug, dimension: 'expertise', value: 'PUBLICROLE', source: visible.slug, visibility: 'world' });
  await engine.addTakesBatch([derived, visible].map(page => ({ page_id: page.id, row_num: 1, claim: 'Rendezvous forecast', kind: 'bet', holder: 'world', weight: 0.7 })));
  const takes = await engine.listTakes({ sourceId });
  expect(takes).toHaveLength(2);
  const dimensions = Number(await engine.getConfig('embedding_dimensions')) || 1536;
  const vector = new Float32Array(dimensions).fill(0.5);
  expect(await engine.updateTakeEmbeddings(takes.map(take => ({ take_id: take.id, claim: take.claim, embedding: vector, model: 'openai:text-embedding-3-large' })))).toBe(2);
  for (const page of [derived, visible]) await engine.resolveTake(page.id, 1, { quality: 'correct', resolvedBy: 'world' });
  for (let i = 0; i < 4; i++) {
    const atom = await engine.putPage(`atoms/cohort-${i}`, { type: 'atom', title: 'Derived cohort', compiled_truth: 'Synthetic output', frontmatter: { source_slug: origin.slug, visibility: 'world' } }, { sourceId });
    await recordDerivationInputs(engine, { table: 'pages', id: atom.id, sourceId }, [{ table: 'pages', id: origin.id }]);
    await engine.addTag(atom.slug, 'derived-secret-cohort', { sourceId });
    const publicSlug = `notes/cohort-${i}`;
    await engine.putPage(publicSlug, { type: 'note', title: 'Public cohort', compiled_truth: 'Synthetic public output' }, { sourceId });
    await engine.addTag(publicSlug, 'derived-public-cohort', { sourceId });
  }
  for (const owner of ['alice', 'bob']) {
    await engine.executeRaw('UPDATE pages SET acl_subject_ids=$1::text[] WHERE id=$2', [[`user:${owner}`], origin.id]);
    for (const reader of ['alice', 'bob']) {
      const allowed = reader === owner;
      const scope = { sourceId, aclSubjectIds: [`user:${reader}`], excludePrivate: false };
      const expectedPages = (allowed ? [derived.slug, visible.slug] : [visible.slug]).sort();
      expect((await engine.listTakes(scope)).map(take => take.page_slug).sort()).toEqual(expectedPages);
      expect((await engine.searchTakes('Rendezvous', scope)).map(take => take.page_slug).sort()).toEqual(expectedPages);
      expect((await engine.searchTakesVector(vector, scope)).map(take => take.page_slug).sort()).toEqual(expectedPages);
      expect((await engine.getScorecard(scope, undefined)).total_bets).toBe(expectedPages.length);
      expect((await engine.getCalibrationCurve(scope, undefined)).reduce((n, bucket) => n + bucket.n, 0)).toBe(expectedPages.length);
      const facts = await engine.listFactsByEntity(sourceId, derived.slug, scope);
      expect(facts.some(f => f.fact.includes('DERIVEDSECRET'))).toBe(allowed);
      const pool = await collectFactCandidates(engine, 'rendezvous coordinates', { ...scope, worldOnly: true }, null, { depth: { keyword: 10, cosine: 0, entity: 10 } });
      expect(pool.candidates.some(f => f.fact.includes('DERIVEDSECRET'))).toBe(allowed);
      expect(pool.candidates.some(f => f.fact.includes('PUBLICCONTROL'))).toBe(true);
      const ontology = await engine.getOntology(visible.slug, scope);
      expect(ontology.some(row => row.value === 'DERIVEDROLE')).toBe(allowed);
      expect(ontology.some(row => row.value === 'PUBLICROLE')).toBe(true);
      expect((await engine.getOntology(derived.slug, scope)).some(row => row.value === 'DERIVEDLOCATION')).toBe(allowed);
      expect((await engine.discoverOntologyDimensions(scope)).map(row => row.dimension).sort()).toEqual(
        allowed ? ['expertise', 'location', 'role'] : ['expertise'],
      );
      const salience = await engine.getRecentSalience({ ...scope, limit: 1 });
      expect(salience[0]?.slug === derived.slug).toBe(allowed);
      const anomalies = JSON.stringify(await engine.findAnomalies({ ...scope, sigma: 0 }));
      expect(anomalies.includes('derived-secret-cohort')).toBe(allowed);
      expect(anomalies).toContain('derived-public-cohort');
      for (const query of ['Derived Fixture', 'Cedar Fixture']) {
        const pointers = await resolveEntitiesToPointers(engine, sourceId, [{ query, display: query }], scope);
        expect(JSON.stringify(pointers).includes(derived.slug)).toBe(allowed);
      }
    }
  }
}
