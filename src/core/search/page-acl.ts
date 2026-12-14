/** Caller subjects are server-derived. SQL aliases and parameter expressions are code-owned. */
export function pageAclFilter(alias: string, subjects: string): string {
  const own = (p: string) => `(${p}.acl_subject_ids IS NULL OR ${p}.acl_subject_ids && ${subjects}::text[])`;
  const atom = (p: string) => `(CASE WHEN ${p}.type = 'atom' THEN EXISTS (
    SELECT 1 FROM pages ${p}_acl_origin WHERE ${p}_acl_origin.source_id = ${p}.source_id
      AND ${p}_acl_origin.slug = ${p}.frontmatter->>'source_slug'
      AND ${p}_acl_origin.deleted_at IS NULL AND ${p}_acl_origin.type <> 'atom'
      AND NOT (${p}_acl_origin.type = 'concept' AND ${p}_acl_origin.frontmatter->>'synthesized_by' IS NOT NULL)
      AND ${own(`${p}_acl_origin`)}
      AND EXISTS (SELECT 1 FROM derivation_inputs ${p}_acl_binding
        WHERE ${p}_acl_binding.derived_table='pages' AND ${p}_acl_binding.derived_id=${p}.id::text
          AND ${p}_acl_binding.input_table='pages' AND ${p}_acl_binding.input_id=${p}_acl_origin.id::text)
      AND NOT EXISTS (SELECT 1 FROM derivation_inputs ${p}_acl_other_input
        WHERE ${p}_acl_other_input.derived_table='pages' AND ${p}_acl_other_input.derived_id=${p}.id::text
          AND (${p}_acl_other_input.input_table<>'pages' OR ${p}_acl_other_input.input_id<>${p}_acl_origin.id::text))) ELSE true END)`;
  // Stable input IDs prevent a recreated slug from granting access to an old derivation.
  // Unbound legacy atoms and chained atoms fail closed; trusted local reads omit this policy.
  // Guard casts with CASE, preserving canonical int32 text and indexable pages.id equality.
  return `(${own(alias)} AND ${atom(alias)}
    AND (CASE WHEN ${alias}.type = 'concept' AND ${alias}.frontmatter->>'synthesized_by' IS NOT NULL THEN
      EXISTS (SELECT 1 FROM derivation_inputs ${alias}_acl_binding WHERE ${alias}_acl_binding.derived_table='pages' AND ${alias}_acl_binding.derived_id=${alias}.id::text)
      AND NOT EXISTS (SELECT 1 FROM derivation_inputs ${alias}_acl_input_binding
        LEFT JOIN pages ${alias}_acl_input ON ${alias}_acl_input_binding.input_table='pages' AND ${alias}_acl_input.id = CASE
          WHEN ${alias}_acl_input_binding.input_id ~ '^(0|[1-9][0-9]{0,9}|-[1-9][0-9]{0,9})$' THEN CASE
            WHEN ${alias}_acl_input_binding.input_id::bigint BETWEEN -2147483648 AND 2147483647
            THEN ${alias}_acl_input_binding.input_id::integer ELSE NULL END
          ELSE NULL END
        WHERE ${alias}_acl_input_binding.derived_table='pages' AND ${alias}_acl_input_binding.derived_id=${alias}.id::text
          AND (${alias}_acl_input.id IS NULL OR ${alias}_acl_input.deleted_at IS NOT NULL OR ${alias}_acl_input.source_id<>${alias}.source_id
            OR (${alias}_acl_input.type='concept' AND ${alias}_acl_input.frontmatter->>'synthesized_by' IS NOT NULL)
            OR NOT ${own(`${alias}_acl_input`)} OR NOT ${atom(`${alias}_acl_input`)})) ELSE true END))`;
}

/**
 * The reader's subjects as an inline SQL text[] expression, for raw SQL whose filters are built without bound
 * parameters (entity-views.ts). Each subject is hex-encoded, so no subject text reaches the SQL source.
 */
export function aclSubjectsSql(subjects: readonly string[]): string {
  if (subjects.length === 0) return `ARRAY[]::text[]`;
  const hex = subjects.map((s) => `'${Buffer.from(s, 'utf8').toString('hex')}'`).join(',');
  return `ARRAY(SELECT convert_from(decode(acl_subject_hex, 'hex'), 'UTF8') FROM unnest(ARRAY[${hex}]::text[]) AS acl_subject_hex)`;
}
