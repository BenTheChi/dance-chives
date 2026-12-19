/**
 * @jest-environment node
 *
 * Deleting an event or an account, against a disposable Neo4j and Postgres:
 * everything that belongs to it goes, nothing else does, and the log names each
 * row, including the ones the database removes by itself.
 * `npm run test:action-log`; skipped without the databases.
 */
import type { Driver } from "neo4j-driver";
import type { PrismaClient } from "@prisma/client";

jest.mock("@/lib/google-places", () => ({}));
jest.mock("@/lib/R2", () => ({ deleteFromR2: jest.fn(async () => true) }));
jest.mock("@/auth", () => ({
  auth: async () => ({ user: { id: "boss", auth: 4 } }),
  signIn: jest.fn(),
  signOut: jest.fn(),
}));
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
  unstable_cache: (work: unknown) => work,
}));

const ready =
  process.env.ACTION_LOG_TEST_DATABASE_URL &&
  process.env.ACTION_LOG_TEST_NEO4J_URI;
const suite = ready ? describe : describe.skip;

jest.setTimeout(30000);

suite("deleting", () => {
  let driver: Driver;
  let prisma: PrismaClient;

  const cypher = async (query: string) => {
    const session = driver.session();
    try {
      return (await session.run(query)).records;
    } finally {
      await session.close();
    }
  };
  const nodes = async () =>
    (
      await cypher("MATCH (n) RETURN coalesce(n.id, n.name) AS id ORDER BY id")
    ).map((r) => r.get("id"));
  const log = async () =>
    (await prisma.actionLogOutbox.findMany()).map((e) => ({
      ...e,
      line: `${e.operation} ${e.resource} ${e.resourceId}`,
    }));
  const clear = async () => {
    await cypher("MATCH (n) DETACH DELETE n");
    await prisma.contribution.deleteMany();
    await prisma.eventCard.deleteMany();
    await prisma.user.deleteMany();
    await prisma.actionLogOutbox.deleteMany();
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.ACTION_LOG_TEST_DATABASE_URL;
    process.env.NEO4J_URI = process.env.ACTION_LOG_TEST_NEO4J_URI;
    process.env.NEO4J_USERNAME = "neo4j";
    process.env.NEO4J_PASSWORD = "dev_password";
    jest.spyOn(console, "log").mockImplementation(() => {});
    driver = (await import("@/db/driver")).default;
    prisma = (await import("@/lib/primsa")).prisma;
  });

  beforeEach(async () => {
    await clear();
    for (const id of ["boss", "leaver", "stayer"]) {
      await prisma.user.create({
        data: {
          id,
          name: id,
          username: id,
          email: `${id}@test.local`,
          auth: id === "boss" ? 4 : 1,
        },
      });
    }
    await prisma.react.create({
      data: { userId: "leaver", videoId: "v1", fire: [2] },
    });
    await prisma.react.create({
      data: { userId: "stayer", videoId: "v1", fire: [1] },
    });
    await prisma.notification.create({
      data: {
        id: "note",
        userId: "leaver",
        type: "x",
        title: "t",
        message: "m",
      },
    });
    await prisma.contribution.create({
      data: {
        id: "fix",
        eventId: "e1",
        field: "city",
        newValue: { name: "Lyon" },
        userId: "leaver",
      },
    });
    await cypher(`
      CREATE (:User {id: 'boss', username: 'boss'}), (:User {id: 'stayer', username: 'stayer'})
      CREATE (u:User {id: 'leaver', username: 'leaver', displayName: 'L'})
      CREATE (st:Style {name: 'Popping'})
      CREATE (e:Event {id: 'e1', title: 'One'})
      CREATE (s:Section {id: 's1'})-[:IN]->(e)
      CREATE (b:Bracket {id: 'b1'})-[:IN]->(s)
      CREATE (v:Video {id: 'v1'})-[:IN]->(b)
      CREATE (w:Video {id: 'v2'})-[:IN]->(s)
      CREATE (v)-[:STYLE]->(st)
      CREATE (u)-[:WINNER]->(s)
      CREATE (:Image {id: 'poster'})-[:POSTER_OF]->(e)
      CREATE (:Image {id: 'photo'})-[:PHOTO]->(e)
      CREATE (:Image {id: 'section-poster'})-[:POSTER_OF]->(s)
      CREATE (o:Event {id: 'other'})
      CREATE (:Section {id: 'other-s'})-[:IN]->(o)
      CREATE (:Image {id: 'other-poster'})-[:POSTER_OF]->(o)`);
    await prisma.eventCard.create({
      data: { eventId: "e1", title: "One", status: "visible" },
    });
    await prisma.eventDate.create({
      data: {
        id: "d1",
        eventId: "e1",
        startUtc: new Date("2026-01-01"),
        endUtc: new Date("2026-01-02"),
        kind: "allDay",
      },
    });
    await prisma.sectionCard.create({
      data: { sectionId: "s1", eventId: "e1", title: "Finals" },
    });
    await prisma.actionLogOutbox.deleteMany();
  });

  afterAll(async () => {
    await clear();
    await driver.close();
    await prisma.$disconnect();
  });

  it("takes everything in an event with it, and nothing else", async () => {
    const { deleteEvent } = await import("@/db/queries/event");
    const { runAction } = await import("./action");
    await runAction({ source: "user/boss", action: "event.delete" }, () =>
      deleteEvent("e1"),
    );

    expect(await nodes()).toEqual(
      ["Popping", "boss", "leaver", "other", "other-poster", "other-s", "stayer"].sort(),
    );

    const entries = await log();
    const lines = entries.map((e) => e.line);
    expect(lines).toEqual(
      expect.arrayContaining([
        "delete EventCard e1",
        "delete EventDate d1",
        "delete SectionCard s1",
        "delete Event e1",
        "delete Section s1",
        "delete Bracket b1",
        "delete Video v1",
        "delete Video v2",
        "delete Image poster",
        "delete Image photo",
        "delete Image section-poster",
      ]),
    );
    expect(lines.filter((l) => /unaccounted|other/.test(l))).toEqual([]);
    expect(new Set(entries.map((e) => e.actionId)).size).toBe(1);
    expect(entries.find((e) => e.resource === "EventDate")?.evidence).toBe(
      "because EventCard e1 was deleted",
    );
    expect(entries.find((e) => e.resource === "EventCard")?.evidence).toBeNull();
  });

  it("deletes an event that has nothing in it", async () => {
    const { deleteEvent } = await import("@/db/queries/event");
    await cypher("CREATE (:Event {id: 'empty'})");
    await deleteEvent("empty");
    expect(await nodes()).not.toContain("empty");
  });

  it("deletes an account that made corrections, and keeps the corrections", async () => {
    const { deleteUserAccount } = await import(
      "@/lib/server_actions/auth_actions"
    );
    expect(await deleteUserAccount("leaver", false)).toEqual({ success: true });

    expect(await prisma.user.count({ where: { id: "leaver" } })).toBe(0);
    expect(await prisma.contribution.findUnique({ where: { id: "fix" } })).toMatchObject({
      userId: null,
      field: "city",
      newValue: { name: "Lyon" },
    });
    expect(await prisma.react.count()).toBe(1);

    const entries = await log();
    const lines = entries.map((e) => e.line);
    expect(lines).toEqual(
      expect.arrayContaining([
        "delete User leaver",
        "delete React leaver:v1",
        "delete Notification note",
        "update Contribution fix",
      ]),
    );
    expect(lines.filter((l) => /unaccounted|stayer/.test(l))).toEqual([]);
    const fix = entries.find((e) => e.resource === "Contribution");
    expect(fix?.changes).toEqual({ userId: { old: "leaver", new: null } });
    expect(fix?.evidence).toBe("because User leaver was deleted");
  });

  it("gives corrections to the account that survives a merge", async () => {
    const { executeAccountMerge } = await import(
      "@/lib/server_actions/auth_actions"
    );
    await cypher("MATCH (u:User {id: 'leaver'}) DETACH DELETE u");
    await executeAccountMerge({
      sourceUserId: "leaver",
      targetUserId: "stayer",
    });

    expect(await prisma.user.count({ where: { id: "leaver" } })).toBe(0);
    expect(
      await prisma.contribution.findUnique({ where: { id: "fix" } }),
    ).toMatchObject({ userId: "stayer" });
  });
});
