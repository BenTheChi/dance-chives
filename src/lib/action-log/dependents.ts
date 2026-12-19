/**
 * What Postgres removes by itself when a row is deleted.
 *
 * A foreign key can delete or blank other rows, and no query of ours mentions
 * them: delete an account and its reactions and requests go too. So before a
 * delete runs, the database is asked what hangs off that table, and those rows
 * are read. Asked, not listed here, so a table added next year is included.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { EXCLUDED_MODELS } from "./resources";

interface ForeignKey {
  parent: string;
  /** Parent field -> child field, by their Prisma names. */
  fields: { parent: string; child: string }[];
  child: string;
  /** Whether the child row goes, rather than only losing its link. */
  cascades: boolean;
}

type Model = (typeof Prisma.dmmf.datamodel.models)[number];

const modelOf = new Map<string, Model>(
  Prisma.dmmf.datamodel.models.map((model) => [model.dbName ?? model.name, model]),
);

function fieldOf(model: Model, column: string): string | undefined {
  return model.fields.find((f) => (f.dbName ?? f.name) === column)?.name;
}

let loaded: Promise<ForeignKey[]> | undefined;

async function load(base: PrismaClient): Promise<ForeignKey[]> {
  const rows = await base.$queryRaw<
    {
      parent: string;
      child: string;
      action: string;
      parent_columns: string[];
      child_columns: string[];
    }[]
  >`
    SELECT p.relname::text AS parent, c.relname::text AS child, k.confdeltype::text AS action,
      ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY u(n, i)
            JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.n ORDER BY u.i) AS parent_columns,
      ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY u(n, i)
            JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.n ORDER BY u.i) AS child_columns
    FROM pg_constraint k
    JOIN pg_class p ON p.oid = k.confrelid
    JOIN pg_class c ON c.oid = k.conrelid
    WHERE k.contype = 'f' AND k.confdeltype IN ('c', 'n', 'd')
      AND p.relnamespace = 'public'::regnamespace`;

  return rows.flatMap((row) => {
    const parent = modelOf.get(row.parent);
    const child = modelOf.get(row.child);
    if (!parent || !child || EXCLUDED_MODELS.has(child.name)) return [];
    const fields = row.parent_columns.map((column, i) => ({
      parent: fieldOf(parent, column),
      child: fieldOf(child, row.child_columns[i]),
    }));
    if (fields.some((pair) => !pair.parent || !pair.child)) return [];
    return [
      {
        parent: parent.name,
        child: child.name,
        fields: fields as ForeignKey["fields"],
        cascades: row.action === "c",
      },
    ];
  });
}

/** The keys pointing at this model. Read once; a failure is not remembered. */
export async function keysInto(
  base: PrismaClient,
  model: string,
): Promise<ForeignKey[]> {
  loaded ??= load(base).catch((error) => {
    loaded = undefined;
    throw error;
  });
  return (await loaded).filter((key) => key.parent === model);
}
