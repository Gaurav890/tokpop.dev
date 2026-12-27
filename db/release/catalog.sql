-- Structural inventory. Sequence values and account data never enter the result.
WITH relations AS (
  SELECT c.* FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
), items(kind, object, definition) AS (
  SELECT 'relation', relname::text, concat_ws('|', relkind, relpersistence, relrowsecurity, relforcerowsecurity) FROM relations
  UNION ALL
  SELECT 'column', r.relname || '.' || a.attname,
         concat_ws('|', format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity,
                   a.attgenerated, coalesce(pg_get_expr(d.adbin, d.adrelid), ''), a.attcollation::regcollation::text)
  FROM relations r JOIN pg_attribute a ON a.attrelid = r.oid
  LEFT JOIN pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
  WHERE a.attnum > 0 AND NOT a.attisdropped AND r.relkind <> 'S'
  UNION ALL
  SELECT 'constraint', r.relname || '.' || c.conname, pg_get_constraintdef(c.oid)
  FROM relations r JOIN pg_constraint c ON c.conrelid = r.oid
  UNION ALL
  SELECT 'index', r.relname::text, concat_ws('|', pg_get_indexdef(i.indexrelid), i.indisvalid, i.indisready)
  FROM relations r JOIN pg_index i ON i.indrelid = r.oid
  UNION ALL
  SELECT 'sequence', r.relname::text,
         concat_ws('|', s.seqtypid::regtype, s.seqstart, s.seqincrement, s.seqmin, s.seqmax,
                   s.seqcache, s.seqcycle, owner_table.oid::regclass, a.attname, dep.deptype, r.relowner = owner_table.relowner)
  FROM relations r JOIN pg_sequence s ON s.seqrelid = r.oid
  LEFT JOIN pg_depend dep ON dep.classid = 'pg_class'::regclass AND dep.objid = r.oid
       AND dep.refclassid = 'pg_class'::regclass AND dep.deptype IN ('i', 'a')
  LEFT JOIN pg_class owner_table ON owner_table.oid = dep.refobjid
  LEFT JOIN pg_attribute a ON a.attrelid = dep.refobjid AND a.attnum = dep.refobjsubid
  UNION ALL
  SELECT 'policy', r.relname || '.' || p.polname, concat_ws('|', p.polcmd, p.polpermissive, p.polroles::text, pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
  FROM relations r JOIN pg_policy p ON p.polrelid = r.oid
  UNION ALL
  SELECT 'trigger', r.relname || '.' || t.tgname, pg_get_triggerdef(t.oid)
  FROM relations r JOIN pg_trigger t ON t.tgrelid = r.oid WHERE NOT t.tgisinternal
)
SELECT kind, object, definition FROM items
ORDER BY kind COLLATE "C", object COLLATE "C", definition COLLATE "C";
