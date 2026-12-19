/**
 * Records every Postgres write that leaves through Prisma, on every model.
 *
 * Raw SQL is the hole: Prisma cannot say which rows it touched. A raw write is
 * wrapped in `rawWrite()`, which is told. One that is not is logged as
 * unaccounted. `$queryRaw` is checked too, because `INSERT ... RETURNING` goes
 * through it: that is how cities are created.
 *
 * Known limits: a write inside an interactive `$transaction` is read back from
 * outside it and would look unchanged, and a nested write (`data: { cards: {
 * create } }`) hides the inner row. Nothing here uses the first; the second is
 * reported as unaccounted.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  assertLabelled,
  isStrict,
  recordTouch,
  recordUnaccounted,
  type LogEntry,
} from "./action";
import { keysInto } from "./dependents";
import type { Row } from "./net-changes";
import { EXCLUDED_MODELS, primaryKeyOf, redact } from "./resources";

type Args = Record<string, unknown>;
type Delegate = Record<
  "findMany" | "findUnique" | "createManyAndReturn",
  (args: unknown) => Promise<unknown>
>;

const WRITES: ReadonlySet<string> = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

const RAW_WRITE = /\b(insert\s+into|update\s+\S+\s+set|delete\s+from|merge\s+into)\b/i;

// Global for the same reason as the open action: see action.ts.
const shared = globalThis as unknown as {
  actionLogRaw?: AsyncLocalStorage<true>;
};
const declaredRaw = (shared.actionLogRaw ??= new AsyncLocalStorage<true>());

const relationFields = new Map(
  Prisma.dmmf.datamodel.models.map((model) => [
    model.name as string,
    new Set(
      model.fields.filter((f) => f.kind === "object").map((f) => f.name),
    ),
  ]),
);

function delegate(base: PrismaClient, model: string): Delegate {
  const name = model[0].toLowerCase() + model.slice(1);
  return (base as unknown as Record<string, Delegate>)[name];
}

function keyWhere(model: string, row: Row): Args {
  const key = primaryKeyOf(model);
  return Object.fromEntries(key.map((field) => [field, row[field]]));
}

function idOf(model: string, row: Row): string {
  return primaryKeyOf(model)
    .map((field) => String(row[field]))
    .join(":");
}

function hasNestedWrite(model: string, args: Args): boolean {
  const relations = relationFields.get(model);
  if (!relations) return false;
  return [args.data, args.create, args.update]
    .flat()
    .some(
      (data) =>
        data != null &&
        typeof data === "object" &&
        Object.keys(data).some((field) => relations.has(field)),
    );
}

async function record(
  model: string,
  before: Row | null,
  after: Row | null,
  because?: string,
): Promise<void> {
  const row = after ?? before;
  if (!row) return;
  await recordTouch({
    store: "postgres",
    resource: model,
    resourceId: idOf(model, row),
    keyFields: primaryKeyOf(model),
    before: before && redact(before),
    after: after && redact(after),
    ...(because ? { because } : {}),
  });
}

/** Logging trouble is reported, never thrown at the person saving. */
async function quietly(what: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (isStrict()) throw error;
    console.error(`[action-log] could not record ${what}`, error);
    await recordUnaccounted("postgres", what);
  }
}

interface Dependent {
  model: string;
  row: Row;
  because: string;
}

/** Rows Postgres will remove or blank if these are deleted, at any depth. */
async function dependentsOf(
  base: PrismaClient,
  model: string,
  rows: Row[],
  seen = new Set<string>(),
): Promise<Dependent[]> {
  const found: Dependent[] = [];
  if (rows.length === 0) return found;
  for (const key of await keysInto(base, model)) {
    const children = (await delegate(base, key.child).findMany({
      where: {
        OR: rows.map((row) =>
          Object.fromEntries(key.fields.map((f) => [f.child, row[f.parent]])),
        ),
      },
    })) as Row[];
    const fresh = children.filter((row) => {
      const id = `${key.child}:${idOf(key.child, row)}`;
      return !seen.has(id) && seen.add(id);
    });
    for (const row of fresh) {
      const parent = rows.find((p) =>
        key.fields.every((f) => p[f.parent] === row[f.child]),
      );
      found.push({
        model: key.child,
        row,
        because: `because ${model} ${parent ? idOf(model, parent) : ""} was deleted`,
      });
    }
    if (key.cascades) {
      found.push(...(await dependentsOf(base, key.child, fresh, seen)));
    }
  }
  return found;
}

async function rowsNow(
  base: PrismaClient,
  model: string,
  rows: Row[],
): Promise<Map<string, Row>> {
  if (rows.length === 0) return new Map();
  const found = (await delegate(base, model).findMany({
    where: { OR: rows.map((row) => keyWhere(model, row)) },
  })) as Row[];
  return new Map(found.map((row) => [idOf(model, row), row]));
}

async function loggedWrite(
  base: PrismaClient,
  model: string,
  operation: string,
  args: Args,
  query: (args: Args) => Promise<unknown>,
): Promise<unknown> {
  const what = `${model}.${operation}`;
  assertLabelled(what);

  const table = delegate(base, model);
  const before: Row[] = [];

  if (!operation.startsWith("create")) {
    await quietly(`${what} (before)`, async () => {
      if (operation.includes("Many")) {
        before.push(
          ...((await table.findMany({ where: args.where })) as Row[]),
        );
      } else {
        const row = (await table.findUnique({ where: args.where })) as Row | null;
        if (row) before.push(row);
      }
    });
  }

  const dependents: Dependent[] = [];
  if (operation.startsWith("delete")) {
    await quietly(`${what} (what goes with it)`, async () => {
      dependents.push(...(await dependentsOf(base, model, before)));
    });
  }

  // createMany only returns a count, so ask for the rows and count them.
  let created: Row[] | null = null;
  let result: unknown;
  if (operation === "createMany") {
    created = (await table.createManyAndReturn(args)) as Row[];
    result = { count: created.length };
  } else if (operation === "create" || operation === "upsert") {
    // A narrowed `select` may leave out the key needed to find the row again.
    const select = args.select as Args | undefined;
    const extra = select
      ? primaryKeyOf(model).filter((field) => !select[field])
      : [];
    const full = (await query(
      extra.length > 0
        ? {
            ...args,
            select: {
              ...select,
              ...Object.fromEntries(extra.map((field) => [field, true])),
            },
          }
        : args,
    )) as Row;
    created = before.length === 0 ? [full] : null;
    result =
      extra.length > 0
        ? Object.fromEntries(
            Object.entries(full).filter(([field]) => !extra.includes(field)),
          )
        : full;
  } else {
    result = await query(args);
    if (operation === "createManyAndReturn") created = result as Row[];
  }

  await quietly(what, async () => {
    const touched = created ?? before;
    const gone = operation.startsWith("delete");
    const after = gone
      ? new Map<string, Row>()
      : await rowsNow(base, model, touched);
    for (const row of touched) {
      await record(
        model,
        created ? null : row,
        after.get(idOf(model, row)) ?? null,
      );
    }
    // Read back rather than assumed: a key may remove the row or only blank it.
    for (const child of new Set(dependents.map((d) => d.model))) {
      const mine = dependents.filter((d) => d.model === child);
      const now = await rowsNow(
        base,
        child,
        mine.map((d) => d.row),
      );
      for (const { row, because } of mine) {
        await record(child, row, now.get(idOf(child, row)) ?? null, because);
      }
    }
    if (hasNestedWrite(model, args)) {
      await recordUnaccounted("postgres", `${what} (nested write)`);
    }
  });

  return result;
}

function rawText(args: unknown): string {
  if (Array.isArray(args)) return args.map(rawText).join(" ");
  if (args && typeof args === "object" && "strings" in args) {
    return (args as { strings: string[] }).strings.join(" ");
  }
  return typeof args === "string" ? args : "";
}

async function loggedRaw(
  args: unknown,
  query: (args: never) => Promise<unknown>,
): Promise<unknown> {
  const sql = rawText(args);
  if (!RAW_WRITE.test(sql) || declaredRaw.getStore()) {
    return query(args as never);
  }
  const what = `raw SQL: ${sql.replace(/\s+/g, " ").trim().slice(0, 120)}`;
  if (isStrict()) throw new Error(`[action-log] undeclared ${what}`);
  const result = await query(args as never);
  await recordUnaccounted("postgres", what);
  return result;
}

/**
 * Run raw SQL that writes, naming the rows it touches.
 *
 * `read` returns those rows as they currently stand; it is called before and
 * after. `resource` is the model name, or the table name where there is none.
 */
export async function rawWrite<T>(
  target: { resource: string; read: () => Promise<Row[]> },
  work: () => Promise<T>,
): Promise<T> {
  const { resource, read } = target;
  assertLabelled(`raw write to ${resource}`);

  const before = new Map<string, Row>();
  await quietly(`raw write to ${resource} (before)`, async () => {
    for (const row of await read()) before.set(idOf(resource, row), row);
  });

  const result = await declaredRaw.run(true, async () => await work());

  await quietly(`raw write to ${resource}`, async () => {
    const after = new Map<string, Row>();
    for (const row of await read()) after.set(idOf(resource, row), row);
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      await record(resource, before.get(id) ?? null, after.get(id) ?? null);
    }
  });

  return result;
}

/**
 * Typed back to PrismaClient: the hook adds no methods, and the extended type
 * is not accepted by the auth adapter or by existing callers.
 */
export function withActionLog(base: PrismaClient): PrismaClient {
  return base.$extends({
    name: "action-log",
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }) {
          if (!WRITES.has(operation) || EXCLUDED_MODELS.has(model)) {
            return query(args);
          }
          return loggedWrite(
            base,
            model,
            operation,
            (args ?? {}) as Args,
            query as (args: Args) => Promise<unknown>,
          );
        },
      },
      $queryRaw: ({ args, query }) => loggedRaw(args, query),
      $executeRaw: ({ args, query }) => loggedRaw(args, query),
      $queryRawUnsafe: ({ args, query }) => loggedRaw(args, query),
      $executeRawUnsafe: ({ args, query }) => loggedRaw(args, query),
    },
  }) as unknown as PrismaClient;
}

/** Leaves entries in the waiting table for the box to collect. */
export function outboxWriter(base: PrismaClient) {
  return async (entries: LogEntry[]): Promise<void> => {
    const json = (value: unknown) =>
      value == null
        ? Prisma.DbNull
        : (JSON.parse(
            JSON.stringify(value, (_key, v) =>
              typeof v === "bigint" ? v.toString() : v,
            ),
          ) as Prisma.InputJsonValue);
    await base.actionLogOutbox.createMany({
      data: entries.map((entry) => ({
        ...entry,
        changes: json(entry.changes) as Prisma.InputJsonValue,
        before: json(entry.before),
        after: json(entry.after),
      })),
    });
  };
}
