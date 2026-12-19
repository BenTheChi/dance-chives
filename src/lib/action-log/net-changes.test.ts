import { netChanges, type Touch } from "./net-changes";

const touch = (over: Partial<Touch>): Touch => ({
  store: "postgres",
  resource: "EventDate",
  resourceId: "1",
  keyFields: ["id"],
  before: null,
  after: null,
  ...over,
});

describe("netChanges", () => {
  it("cancels a row deleted and recreated under a new id", () => {
    expect(
      netChanges([
        touch({ before: { id: "1", date: "2026-01-01", createdAt: "a" } }),
        touch({
          resourceId: "2",
          after: { id: "2", date: "2026-01-01", createdAt: "b" },
        }),
      ]),
    ).toEqual([]);
  });

  it("keeps the real change when only one of several rows differs", () => {
    const result = netChanges([
      touch({ before: { id: "1", date: "jan" } }),
      touch({ resourceId: "2", before: { id: "2", date: "feb" } }),
      touch({ resourceId: "3", after: { id: "3", date: "jan" } }),
      touch({ resourceId: "4", after: { id: "4", date: "mar" } }),
    ]);
    expect(result.map((c) => [c.operation, c.resourceId])).toEqual([
      ["delete", "2"],
      ["create", "4"],
    ]);
  });

  it("cancels duplicates one for one", () => {
    const result = netChanges([
      touch({ before: { id: "1", date: "jan" } }),
      touch({ resourceId: "2", after: { id: "2", date: "jan" } }),
      touch({ resourceId: "3", after: { id: "3", date: "jan" } }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].operation).toBe("create");
  });

  it("tells filling a blank from overwriting a value", () => {
    const [change] = netChanges([
      touch({
        before: { id: "1", city: null, style: "House" },
        after: { id: "1", city: "Osaka", style: "Popping" },
      }),
    ]);
    expect(change.changes).toEqual({
      city: { old: null, new: "Osaka" },
      style: { old: "House", new: "Popping" },
    });
  });

  it("ignores an update that only moved a timestamp", () => {
    expect(
      netChanges([
        touch({
          before: { id: "1", updatedAt: "a" },
          after: { id: "1", updatedAt: "b" },
        }),
      ]),
    ).toEqual([]);
  });
});
