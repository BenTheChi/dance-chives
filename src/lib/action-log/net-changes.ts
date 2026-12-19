/**
 * Turns everything an action touched into what it actually changed.
 *
 * The event editor deletes and recreates an event's dates and sections on every
 * save. Logged write by write, a typo fix in a title would read as every date
 * being removed and re-added. So resources are compared at the start and end of
 * the action, and a row deleted and recreated with the same content cancels out
 * even though it came back under a new id.
 */

export type Row = Record<string, unknown>;
export type Store = "postgres" | "neo4j";

export interface Touch {
  store: Store;
  resource: string;
  resourceId: string;
  /** Key fields, ignored when matching a recreated row to the one it replaced. */
  keyFields: readonly string[];
  /** null: did not exist. */
  before: Row | null;
  after: Row | null;
  /** Why, when that differs from the rest of the action. */
  because?: string;
}

export interface Change {
  store: Store;
  resource: string;
  resourceId: string;
  operation: "create" | "update" | "delete";
  changes: Record<string, { old: unknown; new: unknown }>;
  before: Row | null;
  after: Row | null;
  because?: string;
}

/** Bookkeeping that moves on every save and so never makes a row "changed". */
const CLOCK_FIELDS: ReadonlySet<string> = new Set(["createdAt", "updatedAt"]);

/** Key order is not meaningful in JSON; list order is. */
function stable(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return v;
  });
}

function diff(before: Row | null, after: Row | null): Change["changes"] {
  const changes: Change["changes"] = {};
  const fields = new Set([
    ...Object.keys(before ?? {}),
    ...Object.keys(after ?? {}),
  ]);
  for (const field of fields) {
    const old = before?.[field] ?? null;
    const next = after?.[field] ?? null;
    if (stable(old) !== stable(next)) changes[field] = { old, new: next };
  }
  return changes;
}

function contentKey(touch: Touch, row: Row): string {
  const content = Object.fromEntries(
    Object.entries(row).filter(
      ([field]) => !touch.keyFields.includes(field) && !CLOCK_FIELDS.has(field),
    ),
  );
  return `${touch.store}:${touch.resource}:${stable(content)}`;
}

export function netChanges(touches: Iterable<Touch>): Change[] {
  const all = [...touches].filter((t) => t.before || t.after);

  const deletedByContent = new Map<string, Touch[]>();
  for (const touch of all) {
    if (touch.before && !touch.after) {
      const key = contentKey(touch, touch.before);
      deletedByContent.set(key, [...(deletedByContent.get(key) ?? []), touch]);
    }
  }

  const cancelled = new Set<Touch>();
  for (const touch of all) {
    if (touch.before || !touch.after) continue;
    const twin = deletedByContent.get(contentKey(touch, touch.after))?.pop();
    if (twin) {
      cancelled.add(touch);
      cancelled.add(twin);
    }
  }

  return all.flatMap((touch) => {
    if (cancelled.has(touch)) return [];
    const { store, resource, resourceId, before, after, because } = touch;
    const changes = diff(before, after);
    const operation = !before ? "create" : !after ? "delete" : "update";
    if (
      operation === "update" &&
      Object.keys(changes).every((field) => CLOCK_FIELDS.has(field))
    ) {
      return [];
    }
    return [
      {
        store,
        resource,
        resourceId,
        operation,
        changes,
        before,
        after,
        ...(because ? { because } : {}),
      },
    ];
  });
}
