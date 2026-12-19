/**
 * Records every Neo4j write that leaves through the driver, with nothing to
 * remember at the call site.
 *
 * Cypher is free text, so a query cannot be asked what it touches. But the
 * site's writes name their targets in their parameters: an event id, a list of
 * style names, a country code. So before a write runs, every node those
 * parameters could mean is copied, along with its links. When the action ends
 * the same nodes are read again and compared.
 *
 * The guess is then checked rather than trusted. Neo4j reports how many nodes
 * and links each query created and deleted; if the totals for the action do not
 * match what was seen to change, that is logged as unaccounted. It is what
 * stops a node created as a side effect from going missing quietly.
 *
 * Known limits: the check is on counts, so it cannot notice a property changed
 * on a node no parameter names; and another person editing the same event in
 * the same second can have their change grouped with this one.
 */

import {
  isInt,
  type Driver,
  type Integer,
  type ManagedTransaction,
  type QueryResult,
  type Session,
  type Transaction,
} from "neo4j-driver";
import {
  actionState,
  assertLabelled,
  isStrict,
  recordTouch,
  recordUnaccounted,
  runAction,
  hasOpenAction,
  UNLABELLED,
} from "./action";
import type { Row } from "./net-changes";
import { redact } from "./resources";

/** Whole words only: nearly every read mentions `createdAt`. */
const WRITE =
  /\b(CREATE|MERGE|SET|DELETE|REMOVE|apoc\.(create|merge|refactor|periodic|cypher))\b/i;

/** How each kind of node is identified. */
const KEY_BY_LABEL: Readonly<Record<string, "id" | "code" | "name">> = {
  Event: "id",
  Section: "id",
  Bracket: "id",
  Video: "id",
  Image: "id",
  Workshop: "id",
  Session: "id",
  User: "id",
  City: "id",
  Country: "code",
  Style: "name",
};

/**
 * A style has tens of thousands of links and a city hundreds. Their links are
 * always recorded from the other end, except city -> country, which has none.
 */
const HUBS: ReadonlySet<string> = new Set(["City", "Country", "Style", "IngestRun"]);

/** What hangs below each node, for deletes that name only the top. */
const BELOW: Readonly<Record<string, RegExp>> = {
  Event: /:(Section|Bracket|Video|Image)\b/,
  Section: /:(Bracket|Video)\b/,
  Bracket: /:Video\b/,
};

interface GraphNode {
  key: string;
  kind: string;
  id: string;
  row: Row;
}

interface GraphLink {
  key: string;
  resource: string;
  id: string;
  ends: [string, string];
  row: Row;
}

interface GraphState {
  asked: Set<string>;
  nodes: Map<string, GraphNode>;
  links: Map<string, GraphLink>;
  /** Nodes whose links are being watched. */
  anchors: Set<string>;
  expanded: Set<string>;
  nodesDelta: number;
  linksDelta: number;
  /** Parameters of each query that set properties, to check one was found. */
  propertyWrites: { names: string[]; query: string }[];
  finish: () => Promise<void>;
}

function plain(value: unknown): unknown {
  if (isInt(value)) {
    const int = value as Integer;
    return int.inSafeRange() ? int.toNumber() : int.toString();
  }
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") {
    if (value.constructor !== Object) return String(value);
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, plain(v)]),
    );
  }
  return value;
}

/** Parameters that describe a node and never name one; looking them up is waste. */
const DESCRIBES = /^(title|src|url|description|caption|type|srcType)$|(At|Date|dates)$/;

/** Every parameter value that could be the name of a node. */
export function possibleNames(params: unknown, field = ""): string[] {
  if (typeof params === "string") {
    if (DESCRIBES.test(field)) return [];
    if (!params || params.length > 128 || params.includes("://")) return [];
    // Ids never contain spaces; style names do.
    if (/\s/.test(params) && !/style/i.test(field)) return [];
    return [params];
  }
  if (Array.isArray(params)) {
    return params.flatMap((item) => possibleNames(item, field));
  }
  if (params && typeof params === "object" && params.constructor === Object) {
    return Object.entries(params).flatMap(([key, value]) =>
      possibleNames(value, /style/i.test(field) ? field : key),
    );
  }
  return [];
}

function identify(labels: string[], props: Row): { kind: string; id: string } {
  const kind =
    Object.keys(KEY_BY_LABEL).find((label) => labels.includes(label)) ??
    labels[0] ??
    "Node";
  const id = props[KEY_BY_LABEL[kind] ?? "id"] ?? props.id ?? props.name;
  return { kind, id: String(id) };
}

function toNode(labels: string[], rawProps: unknown): GraphNode {
  const props = plain(rawProps) as Row;
  const { kind, id } = identify(labels, props);
  return {
    key: `${kind}:${id}`,
    kind,
    id,
    row: { ...redact(props), labels: [...labels].sort() },
  };
}

/** One statement per label, because only a labelled match can use the index. */
const FIND_BY_NAME = Object.entries(KEY_BY_LABEL)
  .map(
    ([label, key]) =>
      `MATCH (n:${label}) WHERE n.${key} IN $names RETURN labels(n) AS labels, properties(n) AS props`,
  )
  .join("\nUNION\n");

/**
 * The kind goes into the query text, never a value: `kind` is one of the labels
 * above.
 */
const linksOf = (kind: string) => `
  MATCH (n:${kind}) WHERE n.${KEY_BY_LABEL[kind]} IN $ids
  MATCH (n)-[r]-()
  WITH DISTINCT r, startNode(r) AS a, endNode(r) AS b
  RETURN type(r) AS type, properties(r) AS props,
         labels(a) AS fromLabels, a { .id, .code, .name } AS from,
         labels(b) AS toLabels, b { .id, .code, .name } AS to`;

const CITY_COUNTRY = `
  MATCH (a:City) WHERE a.id IN $ids
  MATCH (a)-[r]->(b:Country)
  RETURN type(r) AS type, properties(r) AS props,
         labels(a) AS fromLabels, a { .id, .code, .name } AS from,
         labels(b) AS toLabels, b { .id, .code, .name } AS to`;

const below = (kind: string) => `
  MATCH (n:${kind}) WHERE n.id IN $ids
  MATCH (n)<-[:IN*1..4]-(d)
  WHERE d:Section OR d:Bracket OR d:Video
  RETURN labels(d) AS labels, properties(d) AS props
  UNION
  MATCH (n:${kind}) WHERE n.id IN $ids
  MATCH (n)<-[:IN*0..4]-(owner)<-[:PHOTO|POSTER_OF|ORIGINAL_POSTER_OF]-(d:Image)
  RETURN labels(d) AS labels, properties(d) AS props`;

/**
 * Reads go through a default (write-mode) session on purpose: that is served by
 * the cluster's leader, so it always sees the write that just happened.
 */
async function read(
  driver: Driver,
  query: string,
  params: Record<string, unknown>,
): Promise<Row[]> {
  const session = driver.session();
  try {
    const result = await session.run(query, params);
    return result.records.map((record) => record.toObject() as Row);
  } finally {
    await session.close();
  }
}

async function readNodes(
  driver: Driver,
  names: Iterable<string>,
): Promise<GraphNode[]> {
  const list = [...names];
  if (list.length === 0) return [];
  const rows = await read(driver, FIND_BY_NAME, { names: list });
  return rows.map((row) => toNode(row.labels as string[], row.props));
}

function byKind(keys: Iterable<string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const key of keys) {
    const at = key.indexOf(":");
    const kind = key.slice(0, at);
    groups.set(kind, [...(groups.get(kind) ?? []), key.slice(at + 1)]);
  }
  return groups;
}

async function readLinks(
  driver: Driver,
  anchors: Iterable<string>,
): Promise<GraphLink[]> {
  const reads = [...byKind(anchors)]
    .filter(([kind]) => kind === "City" || !HUBS.has(kind))
    .map(([kind, ids]) =>
      read(driver, kind === "City" ? CITY_COUNTRY : linksOf(kind), { ids }),
    );
  return (await Promise.all(reads)).flat().map((row) => {
    const from = identify(row.fromLabels as string[], row.from as Row);
    const to = identify(row.toLabels as string[], row.to as Row);
    const resource = `${from.kind}-${row.type}->${to.kind}`;
    const id = `${from.id}->${to.id}`;
    return {
      key: `${resource}:${id}`,
      resource,
      id,
      ends: [`${from.kind}:${from.id}`, `${to.kind}:${to.id}`],
      row: {
        ...(plain(row.props) as Row),
        from: from.id,
        to: to.id,
      },
    };
  });
}

/** Start watching these nodes' links, as they stand now. */
async function anchor(
  driver: Driver,
  state: GraphState,
  keys: string[],
): Promise<void> {
  const fresh = keys.filter((key) => !state.anchors.has(key));
  if (fresh.length === 0) return;
  const links = await readLinks(driver, fresh);
  for (const link of links) {
    // A link to a node already watched has its starting point recorded; what
    // is there now may be this action's own doing. Hubs do not count: their
    // links are only ever seen from this end.
    const watched = link.ends.some(
      (end) =>
        state.anchors.has(end) && !HUBS.has(end.slice(0, end.indexOf(":"))),
    );
    if (watched) continue;
    if (!state.links.has(link.key)) state.links.set(link.key, link);
  }
  for (const key of fresh) state.anchors.add(key);
}

async function snapshotBefore(
  driver: Driver,
  state: GraphState,
  query: string,
  names: string[],
): Promise<void> {
  const unasked = [...new Set(names)].filter((name) => !state.asked.has(name));
  for (const node of await readNodes(driver, unasked)) {
    if (!state.nodes.has(node.key)) state.nodes.set(node.key, node);
  }
  for (const name of unasked) state.asked.add(name);

  const wanted = new Set(names);
  const named = [...state.nodes.values()].filter((node) => wanted.has(node.id));

  if (/\bDELETE\b/i.test(query)) {
    for (const [kind, ids] of byKind(named.map((node) => node.key))) {
      const todo = ids.filter((id) => !state.expanded.has(`${kind}:${id}`));
      if (todo.length === 0 || !BELOW[kind]?.test(query)) continue;
      for (const row of await read(driver, below(kind), { ids: todo })) {
        const node = toNode(row.labels as string[], row.props);
        if (!state.nodes.has(node.key)) state.nodes.set(node.key, node);
        state.asked.add(node.id);
        named.push(node);
      }
      for (const id of todo) state.expanded.add(`${kind}:${id}`);
    }
  }

  // A user can own thousands of events. Their links are seen from the other
  // end unless the user is all the query names.
  const others = named.some((n) => n.kind !== "User" && !HUBS.has(n.kind));
  const skipUsers = others && !/\bDETACH\s+DELETE\s+(u|source)\b/i.test(query);
  await anchor(
    driver,
    state,
    named
      .filter((node) => !(skipUsers && node.kind === "User"))
      .map((node) => node.key),
  );
}

async function finish(driver: Driver, state: GraphState): Promise<void> {
  const before = state.nodes;
  const after = new Map<string, GraphNode>();
  const names = new Set(state.asked);
  for (const node of before.values()) names.add(node.id);
  for (const node of await readNodes(driver, names)) after.set(node.key, node);

  const keys = new Set([...before.keys(), ...after.keys()]);
  const created = [...after.keys()].filter((key) => !before.has(key));
  const linksAfter = new Map(
    (await readLinks(driver, new Set([...state.anchors, ...created]))).map(
      (link) => [link.key, link],
    ),
  );

  let nodesSeen = 0;
  for (const key of keys) {
    const was = before.get(key);
    const is = after.get(key);
    nodesSeen += (is ? 1 : 0) - (was ? 1 : 0);
    await recordTouch({
      store: "neo4j",
      resource: (is ?? was)!.kind,
      resourceId: (is ?? was)!.id,
      // Graph ids are chosen by the site, so a recreated node keeps its own.
      keyFields: [],
      before: was?.row ?? null,
      after: is?.row ?? null,
    });
  }

  let linksSeen = 0;
  for (const key of new Set([...state.links.keys(), ...linksAfter.keys()])) {
    const was = state.links.get(key);
    const is = linksAfter.get(key);
    linksSeen += (is ? 1 : 0) - (was ? 1 : 0);
    await recordTouch({
      store: "neo4j",
      resource: (is ?? was)!.resource,
      resourceId: (is ?? was)!.id,
      keyFields: [],
      before: was?.row ?? null,
      after: is?.row ?? null,
    });
  }

  if (nodesSeen !== state.nodesDelta || linksSeen !== state.linksDelta) {
    await unaccounted(
      `Neo4j reports a net ${state.nodesDelta} nodes and ${state.linksDelta} links; the log saw ${nodesSeen} and ${linksSeen}`,
    );
  }
  const known = new Set(
    [...before.values(), ...after.values()].map((node) => node.id),
  );
  for (const { names: used, query } of state.propertyWrites) {
    if (!used.some((name) => known.has(name))) {
      await unaccounted(`properties set on an unnamed node: ${query}`);
    }
  }
}

async function unaccounted(detail: string): Promise<void> {
  await recordUnaccounted("neo4j", detail);
}

function graphState(driver: Driver): GraphState {
  return actionState("neo4j", () => {
    const state: GraphState = {
      asked: new Set(),
      nodes: new Map(),
      links: new Map(),
      anchors: new Set(),
      expanded: new Set(),
      nodesDelta: 0,
      linksDelta: 0,
      propertyWrites: [],
      finish: () => finish(driver, state),
    };
    return state;
  });
}

type Tally = (state: GraphState) => void;

function tally(
  result: QueryResult,
  query: string,
  names: string[],
): Tally {
  const counts = result.summary.counters.updates();
  return (state) => {
    state.nodesDelta += counts.nodesCreated - counts.nodesDeleted;
    state.linksDelta +=
      counts.relationshipsCreated - counts.relationshipsDeleted;
    if (counts.propertiesSet > 0) {
      state.propertyWrites.push({
        names,
        query: query.replace(/\s+/g, " ").trim().slice(0, 120),
      });
    }
  };
}

type Run = (query: string, params?: unknown, config?: unknown) => unknown;

/**
 * `keep` receives the counts: straight away for a plain run, and only once
 * committed for a transaction, since an attempt that is retried changed nothing.
 */
async function loggedRun(
  driver: Driver,
  run: Run,
  args: Parameters<Run>,
  keep: (count: Tally) => void,
): Promise<unknown> {
  const [query, params] = args;
  const names = possibleNames(params);
  const state = graphState(driver);
  try {
    await snapshotBefore(driver, state, query, names);
  } catch (error) {
    if (isStrict()) throw error;
    console.error("[action-log] could not read the graph before a write", error);
    await unaccounted(`no "before" for: ${query.slice(0, 120)}`);
  }
  const result = (await run(...args)) as QueryResult;
  keep(tally(result, query, names));
  return result;
}

export function isWrite(query: unknown): query is string {
  return typeof query === "string" && WRITE.test(query);
}

function labelled<T>(work: () => Promise<T>): Promise<T> {
  return hasOpenAction() ? work() : runAction(UNLABELLED, work);
}

function wrapTransaction<T extends ManagedTransaction | Transaction>(
  driver: Driver,
  tx: T,
  pending: Tally[],
): T {
  return new Proxy(tx, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const method = value.bind(target);
      if (property === "then") {
        // An explicit transaction can be used without awaiting it, or awaited
        // into a second object. Both have to be the logged one.
        return (
          ok?: (tx: unknown) => unknown,
          fail?: (error: unknown) => unknown,
        ) =>
          method(
            ok &&
              ((begun: Transaction) =>
                ok(wrapTransaction(driver, begun, pending))),
            fail,
          );
      }
      if (property === "run") {
        return (...args: Parameters<Run>) => {
          if (!isWrite(args[0])) return method(...args);
          assertLabelled("a write in a Neo4j transaction");
          if (!hasOpenAction()) {
            pending.push(() => {});
            return method(...args);
          }
          return loggedRun(driver, method, args, (count) =>
            pending.push(count),
          );
        };
      }
      if (property === "commit") {
        return async () => {
          const done = await method();
          if (pending.length === 0) return done;
          if (hasOpenAction()) {
            const state = graphState(driver);
            for (const count of pending) count(state);
          } else {
            await unaccounted("a Neo4j transaction outside any action");
          }
          return done;
        };
      }
      return method;
    },
  });
}

function wrapSession(driver: Driver, session: Session): Session {
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const method = value.bind(target);

      if (property === "run") {
        return (...args: Parameters<Run>) => {
          if (!isWrite(args[0])) return method(...args);
          assertLabelled("a Neo4j write");
          return labelled(() =>
            loggedRun(driver, method, args, (count) =>
              count(graphState(driver)),
            ),
          );
        };
      }
      if (property === "executeWrite" || property === "writeTransaction") {
        return (
          work: (tx: ManagedTransaction) => Promise<unknown>,
          config?: unknown,
        ) => {
          assertLabelled("a Neo4j transaction");
          return labelled(async () => {
            let pending: Tally[] = [];
            const result = await method((tx: ManagedTransaction) => {
              pending = [];
              return work(wrapTransaction(driver, tx, pending));
            }, config);
            const state = graphState(driver);
            for (const count of pending) count(state);
            return result;
          });
        };
      }
      if (property === "beginTransaction") {
        return (...args: unknown[]) =>
          wrapTransaction(driver, method(...args) as Transaction, []);
      }
      return method;
    },
  });
}

export function withGraphLog(driver: Driver): Driver {
  return new Proxy(driver, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const method = value.bind(target);
      if (property === "session") {
        return (...args: unknown[]) => wrapSession(target, method(...args));
      }
      if (property === "executeQuery") {
        return (query: unknown, ...rest: unknown[]) => {
          if (isWrite(query)) {
            throw new Error(
              "[action-log] driver.executeQuery cannot be logged; write through a session",
            );
          }
          return method(query, ...rest);
        };
      }
      return method;
    },
  });
}
