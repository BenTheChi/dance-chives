/**
 * One action: a person (or the system) doing one thing, and everything that
 * one thing changed, whichever database it changed it in.
 *
 * The database connections report what was touched. This says who was behind it,
 * groups it, and hands the net result to the writer when the action ends.
 *
 * Nothing here may fail the work it is watching. A lost log entry is a gap the
 * box's daily comparison can find; a lost edit is somebody's work.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { netChanges, type Row, type Touch } from "./net-changes";

export interface ActionInfo {
  /**
   * Who, then the step: "user/<id>", "system/login". A function is only called
   * if something changed, so finding out who it was costs a read-only request
   * nothing.
   */
  source: string | (() => Promise<string>);
  /** What is being done: "event.edit". */
  action: string;
  evidence?: string | null;
}

export interface LogEntry {
  id: string;
  actionId: string;
  source: string;
  action: string;
  store: string;
  resource: string;
  resourceId: string;
  operation: "create" | "update" | "delete" | "unaccounted";
  changes: unknown;
  before: Row | null;
  after: Row | null;
  evidence: string | null;
}

export type EntryWriter = (entries: LogEntry[]) => Promise<void>;

interface OpenAction extends ActionInfo {
  touches: Map<string, Touch>;
  unaccounted: { store: Touch["store"]; detail: string }[];
  /** Per-database working state, given a last word when the action ends. */
  states: Map<string, { finish: () => Promise<void> }>;
}

export const UNLABELLED: ActionInfo = {
  source: "system/unlabelled",
  action: "unlabelled",
};

/**
 * Held globally, not per module: Next bundles routes and server actions
 * separately and reloads modules in development, while the Prisma client is a
 * global that survives both. Two copies of this state would mean a connection
 * reporting to an action nobody opened.
 */
const shared = globalThis as unknown as {
  actionLog?: {
    storage: AsyncLocalStorage<OpenAction>;
    writer: EntryWriter | null;
  };
};
const state = (shared.actionLog ??= {
  storage: new AsyncLocalStorage<OpenAction>(),
  writer: null,
});
const { storage } = state;

export function setEntryWriter(next: EntryWriter | null): void {
  state.writer = next;
}

/**
 * Strict mode turns a write the log cannot explain into an error, so a test run
 * catches it. Opt-in until every write path is labelled; on before then, it
 * would stop the dev site working at all.
 */
export function isStrict(): boolean {
  return process.env.ACTION_LOG_STRICT === "1";
}

/**
 * Run `work` as one action. An action opened inside another joins it, so a save
 * that calls another save is still one thing somebody did.
 *
 * Entries are written even when `work` throws: the databases do not share a
 * transaction, so a failed action may well have changed something first.
 */
export async function runAction<T>(
  info: ActionInfo,
  work: () => Promise<T>,
): Promise<T> {
  if (storage.getStore()) return work();

  const open: OpenAction = { ...info, touches: new Map(), unaccounted: [], states: new Map() };
  try {
    // Awaited inside the context: a Prisma query does not start until it is
    // awaited, so returning it unawaited would run it unlabelled.
    return await storage.run(open, async () => await work());
  } finally {
    await flush(open);
  }
}

/** Report one resource as it was before and after a write. */
export async function recordTouch(touch: Touch): Promise<void> {
  const open = storage.getStore();
  if (!open) {
    await runAction(UNLABELLED, () => recordTouch(touch));
    return;
  }
  const key = JSON.stringify([touch.store, touch.resource, touch.resourceId]);
  const seen = open.touches.get(key);
  // Keep the first "before": the action's net effect is what matters.
  open.touches.set(key, seen ? { ...seen, after: touch.after } : touch);
}

/** Report a write whose rows could not be identified. */
export async function recordUnaccounted(
  store: Touch["store"],
  detail: string,
): Promise<void> {
  const open = storage.getStore();
  if (!open) {
    await runAction(UNLABELLED, () => recordUnaccounted(store, detail));
    return;
  }
  open.unaccounted.push({ store, detail });
}

export function hasOpenAction(): boolean {
  return storage.getStore() !== undefined;
}

/** State a database hook keeps for the length of the current action. */
export function actionState<T extends { finish: () => Promise<void> }>(
  name: string,
  create: () => T,
): T {
  const open = storage.getStore();
  if (!open) throw new Error("[action-log] no open action");
  const existing = open.states.get(name) as T | undefined;
  if (existing) return existing;
  const made = create();
  open.states.set(name, made);
  return made;
}

/** Called before a write runs, so strict mode stops it instead of regretting it. */
export function assertLabelled(what: string): void {
  if (isStrict() && !storage.getStore()) {
    throw new Error(`[action-log] ${what} ran outside runAction()`);
  }
}

/** An entry with an unknown author beats no entry. */
async function whoDidIt({ source }: ActionInfo): Promise<string> {
  if (typeof source === "string") return source;
  try {
    return await source();
  } catch (error) {
    console.error("[action-log] could not tell who made a change", error);
    return "system/unknown";
  }
}

async function flush(open: OpenAction): Promise<void> {
  for (const [name, { finish }] of open.states) {
    try {
      await storage.run(open, async () => await finish());
    } catch (error) {
      console.error(`[action-log] could not read ${name} after a write`, error);
      open.unaccounted.push({
        store: name as Touch["store"],
        detail: 'no "after": the changes in this action were not read back',
      });
    }
  }
  try {
    const common = {
      actionId: randomUUID(),
      source: "",
      action: open.action,
      evidence: open.evidence ?? null,
    };
    const entries: LogEntry[] = [
      ...netChanges(open.touches.values()).map(({ because, ...change }) => ({
        id: randomUUID(),
        ...common,
        ...change,
        evidence:
          [because, common.evidence].filter(Boolean).join(" | ") || null,
      })),
      ...open.unaccounted.map(({ store, detail }) => ({
        id: randomUUID(),
        ...common,
        store,
        resource: "unknown",
        resourceId: "unknown",
        operation: "unaccounted" as const,
        changes: { detail },
        before: null,
        after: null,
      })),
    ];
    if (entries.length === 0 || !state.writer) return;
    const source = await whoDidIt(open);
    await state.writer(entries.map((entry) => ({ ...entry, source })));
  } catch (error) {
    console.error(`[action-log] lost the entries for ${open.action}`, error);
  }
}
