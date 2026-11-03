import { OperationError, type OperationContext, type ParamDef } from './contract.ts';
import { pageAccessOpts } from './context.ts';
import { requireVersionedDocumentWriteCapability } from './fork-page-policy.ts';

export const FORK_DOCUMENT_WRITE_PARAMS: Record<string, ParamDef> = {
  document_id: {type:'string', description:'Versioned document identity.', fullSurfaceOnly: true},
  document_version_sequence: {type:'number', description:'Monotonic document version.', fullSurfaceOnly: true},
  document_version_hash: {type:'string', description:'Document version SHA-256.', fullSurfaceOnly: true},
  document_acl_generation: {type:'number', description:'Nonnegative ACL generation within the document version.', fullSurfaceOnly: true},
};

export const FORK_PAGE_WRITE_PARAMS: Record<string, ParamDef> = {
  source: { type: 'string', description: 'Source alias; must be within the write grant.', fullSurfaceOnly: true },
  allowed_subject_ids: { type: 'array', items: {type:'string'}, description: 'Page ACL subjects.', fullSurfaceOnly: true },
  ...FORK_DOCUMENT_WRITE_PARAMS,
};

function hasDocumentFence(p: Record<string, unknown>): boolean {
  return Object.keys(FORK_DOCUMENT_WRITE_PARAMS).some(key => p[key] !== undefined);
}

function normalizeDocumentFence(p: Record<string, unknown>) {
  const documentId = typeof p.document_id === 'string' ? p.document_id.trim() : '';
  const versionSequence = p.document_version_sequence as number;
  const versionHash = typeof p.document_version_hash === 'string' ? p.document_version_hash.toLowerCase() : '';
  const aclGeneration = p.document_acl_generation as number | undefined;
  if (!documentId || documentId.length > 200 || /[\u0000-\u001f\u007f]/.test(documentId)
      || !Number.isSafeInteger(versionSequence) || versionSequence < 1 || !/^[a-f0-9]{64}$/.test(versionHash)) {
    throw new OperationError('invalid_params', 'A complete document id, sequence and hash is required.',
      'Supply document_id, a positive document_version_sequence and the SHA-256 document_version_hash together.');
  }
  if (aclGeneration !== undefined && (!Number.isSafeInteger(aclGeneration) || aclGeneration < 0)) {
    throw new OperationError('invalid_params', 'Document ACL generation must be a nonnegative safe integer.',
      'Supply document_acl_generation with the complete document version fence.');
  }
  p.document_id = documentId;
  p.document_version_hash = versionHash;
  return { documentId, versionSequence, versionHash, aclGeneration };
}

export function validateDocumentRetirement(p: Record<string, unknown>, remote?: boolean) {
  if (!hasDocumentFence(p)) return null;
  if (remote !== false) {
    throw new OperationError('permission_denied', 'Versioned document retirement requires a trusted local writer.',
      'Run the scoped document retirement on the brain host.');
  }
  const fence = normalizeDocumentFence(p);
  if (fence.aclGeneration === undefined || p.purge === true || (p.expected_absent !== true && typeof p.expected_revision !== 'string')) {
    throw new OperationError('invalid_params', 'Document retirement requires an ACL generation and a page precondition.',
      'Supply the document fence, ACL generation and either expected_absent or expected_revision. Omit purge.');
  }
  return { ...fence, aclGeneration: fence.aclGeneration };
}

export async function validateForkPageWrite(ctx: OperationContext, p: Record<string, unknown>, sourceId: string): Promise<void> {
  if (p.source !== undefined && p.source_id !== undefined && p.source !== p.source_id) throw new OperationError('invalid_params', 'source and source_id disagree.', "Pass one source identifier, or the same value in source and source_id.");
  if (hasDocumentFence(p)) {
    requireVersionedDocumentWriteCapability(ctx);
    normalizeDocumentFence(p);
  }
  if (p.allowed_subject_ids !== undefined) {
    const acl = p.allowed_subject_ids;
    if (!Array.isArray(acl) || !acl.length || acl.length > 256 || acl.some(x=>typeof x!=='string'||!x.trim()||x.trim().length>200||/[\u0000-\u001f\u007f]/.test(x))) throw new OperationError('invalid_params', 'Page ACL must be a non-empty list of subjects.', "Supply a non-empty allowed_subject_ids list that retains a server-verified caller subject.");
    p.allowed_subject_ids = [...new Set((acl as string[]).map(x => x.trim()))].sort();
    if (ctx.remote !== false && !pageAccessOpts(ctx).aclSubjectIds?.some(x=>(p.allowed_subject_ids as string[]).includes(x))) throw new OperationError('permission_denied', 'A page ACL must retain an authenticated caller subject.', "Use a caller with the required page, source and document grants.");
  }
  if (p.document_id !== undefined && p.allowed_subject_ids === undefined) throw new OperationError('invalid_params', 'Versioned documents require a non-empty allowed_subject_ids ACL', "Supply document_id, a positive document_version_sequence and the SHA-256 document_version_hash together.");
  if (ctx.remote !== false && !ctx.dryRun) {
    const page = await ctx.engine.getPage(p.slug as string, {sourceId,includeDeleted:true});
    if (page?.acl_subject_ids && !pageAccessOpts(ctx).aclSubjectIds?.some(x=>page.acl_subject_ids!.includes(x))) throw new OperationError('permission_denied', 'You are not authorized to modify this page.', "Use a caller with the required page, source and document grants.");
  }
}
