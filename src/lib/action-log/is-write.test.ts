/**
 * @jest-environment node
 *
 * A read taken for a write costs every page view several extra queries and
 * fills the log with edits nobody made. A write taken for a read is not logged.
 */
import { isWrite } from "./neo4j";

describe("isWrite", () => {
  it.each([
    "MATCH (e:Event) RETURN e.createdAt ORDER BY e.createdAt DESC",
    "MATCH (e:Event) RETURN e.deletedAt, e.settings, e.removed",
    "MATCH (c:City) RETURN c.offset",
  ])("leaves a read alone: %s", (query) => {
    expect(isWrite(query)).toBe(false);
  });

  it.each([
    "CREATE (e:Event {id: $id})",
    "MATCH (e:Event {id: $id}) SET e.title = $title, e.createdAt = $now",
    "MERGE (s:Style {name: $name})",
    "MATCH (e:Event {id: $id}) DETACH DELETE e",
    "MATCH (e:Event {id: $id}) REMOVE e.poster",
    "MATCH (e:Event {id: $id}) CALL apoc.create.addLabels(e, $labels) YIELD node RETURN node",
  ])("recognises a write: %s", (query) => {
    expect(isWrite(query)).toBe(true);
  });
});
