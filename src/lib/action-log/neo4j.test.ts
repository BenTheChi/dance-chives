/**
 * @jest-environment node
 *
 * Runs the site's own write functions against a disposable Neo4j and Postgres.
 * The log infers what a query touched, so the only useful question is whether
 * it infers correctly for the queries the site really sends.
 * `npm run test:action-log`; skipped without the databases.
 */
import type { Driver } from "neo4j-driver";
import type { PrismaClient } from "@prisma/client";
import type { City } from "@/types/city";
import type { Event, Section } from "@/types/event";
import { runAction } from "./action";

jest.mock("@/lib/google-places", () => ({}));

const ready =
  process.env.ACTION_LOG_TEST_DATABASE_URL &&
  process.env.ACTION_LOG_TEST_NEO4J_URI;
const suite = ready ? describe : describe.skip;

const osaka: City = {
  id: "ChIJosaka0000000000000000001",
  name: "Osaka",
  countryCode: "JP",
  region: "Osaka",
  timezone: "Asia/Tokyo",
  latitude: 34.69,
  longitude: 135.5,
  slug: "osaka-jp",
};
const lyon: City = {
  id: "ChIJlyon00000000000000000001",
  name: "Lyon",
  countryCode: "FR",
  region: "ARA",
  timezone: "Europe/Paris",
  latitude: 45.76,
  longitude: 4.83,
  slug: "lyon-fr",
};

function section(over: Partial<Section> = {}): Section {
  return {
    id: "s1",
    title: "Breaking 1v1",
    description: "",
    poster: null,
    bgColor: "",
    position: 0,
    applyStylesToVideos: false,
    winners: [],
    judges: [],
    sectionType: "Battle",
    hasBrackets: true,
    videos: [],
    brackets: [
      {
        id: "b1",
        title: "Finals",
        videos: [
          {
            id: "v1",
            title: "Final",
            src: "https://youtu.be/aaaaaaaaaaa",
            type: "battle",
            styles: ["Breaking"],
            taggedWinners: [],
            taggedDancers: [],
          } as never,
        ],
      },
    ],
    styles: ["Breaking"],
    ...over,
  };
}

function event(over: Partial<Event["eventDetails"]> = {}, sections = [section()]) {
  return {
    id: "e1",
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    eventDetails: {
      title: "Jam",
      series: "",
      description: "",
      schedule: "",
      location: "",
      cost: "",
      prize: "",
      website: "",
      instagram: "",
      youtube: "",
      facebook: "",
      status: "visible",
      poster: null,
      originalPoster: null,
      creatorId: "u1",
      dates: [{ date: "01/02/2026" }],
      city: osaka,
      styles: ["Breaking"],
      eventType: "Battle",
      ...over,
    },
    roles: [],
    gallery: [],
    sections,
  } as unknown as Event;
}

// The first query of a run also compiles the app's modules and Neo4j's plans.
jest.setTimeout(30000);

suite("action log on Neo4j", () => {
  let driver: Driver;
  let prisma: PrismaClient;
  let events: typeof import("@/db/queries/event");
  let team: typeof import("@/db/queries/team-member");
  let reorder: typeof import("@/db/queries/reorder");
  let users: typeof import("@/db/queries/user");

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.ACTION_LOG_TEST_DATABASE_URL;
    process.env.NEO4J_URI = process.env.ACTION_LOG_TEST_NEO4J_URI;
    process.env.NEO4J_USERNAME = "neo4j";
    process.env.NEO4J_PASSWORD = "dev_password";
    jest.spyOn(console, "log").mockImplementation(() => {});
    driver = (await import("@/db/driver")).default;
    prisma = (await import("@/lib/primsa")).prisma;
    events = await import("@/db/queries/event");
    team = await import("@/db/queries/team-member");
    reorder = await import("@/db/queries/reorder");
    users = await import("@/db/queries/user");
  }, 30000);

  const cypher = async (query: string) => {
    const session = driver.session();
    try {
      return await session.run(query);
    } finally {
      await session.close();
    }
  };

  beforeEach(async () => {
    await cypher("MATCH (n) DETACH DELETE n");
    await cypher("UNWIND ['u1', 'u2'] AS id CREATE (:User {id: id, username: id})");
    await prisma.city.deleteMany();
    for (const city of [osaka, lyon]) {
      await prisma.city.create({ data: city as never });
    }
    await prisma.actionLogOutbox.deleteMany();
  });

  afterAll(async () => {
    await driver?.close();
    await prisma?.$disconnect();
  });

  const act = <T>(work: () => Promise<T>) =>
    runAction({ source: "user/u1", action: "test" }, work);

  /** "create Event e1" per graph entry. Nothing may ever be unaccounted. */
  async function logged() {
    const rows = await prisma.actionLogOutbox.findMany({
      where: { store: "neo4j" },
    });
    expect(
      rows.filter((r) => r.operation === "unaccounted").map((r) => r.changes),
    ).toEqual([]);
    return rows;
  }
  const lines = async () =>
    (await logged())
      .map((r) => `${r.operation} ${r.resource} ${r.resourceId}`)
      .sort();
  const reset = () => prisma.actionLogOutbox.deleteMany();

  it("logs a new event and everything created alongside it", async () => {
    await act(() => events.insertEvent(event()));
    const all = await lines();
    expect(all).toEqual(
      expect.arrayContaining([
        "create Event e1",
        "create Section s1",
        "create Bracket b1",
        "create Video v1",
        "create City ChIJosaka0000000000000000001",
        "create Country JP",
        "create Style Breaking",
        "create City-IN->Country ChIJosaka0000000000000000001->JP",
        "create Event-IN->City e1->ChIJosaka0000000000000000001",
        "create User-CREATED->Event u1->e1",
      ]),
    );
  });

  it("logs nothing when an event is saved unchanged", async () => {
    await act(() => events.insertEvent(event()));
    await act(() => events.editEvent(event()));
    await reset();
    await act(() => events.editEvent(event()));
    expect(await lines()).toEqual([]);
  });

  it("logs only what an edit changed, though sections are rebuilt", async () => {
    await act(() => events.insertEvent(event()));
    await act(() => events.editEvent(event()));
    await reset();
    await act(() => events.editEvent(event({ title: "Jam 2", city: lyon })));
    expect(await lines()).toEqual([
      "create City ChIJlyon00000000000000000001",
      "create City-IN->Country ChIJlyon00000000000000000001->FR",
      "create Country FR",
      "create Event-IN->City e1->ChIJlyon00000000000000000001",
      "create Event-IN->Country e1->FR",
      "delete Event-IN->City e1->ChIJosaka0000000000000000001",
      "delete Event-IN->Country e1->JP",
      "update Event e1",
    ]);
    const edit = (await logged()).find((r) => r.resource === "Event");
    expect(edit?.changes).toMatchObject({
      title: { old: "Jam", new: "Jam 2" },
    });
  });

  it("logs a section removed by an edit", async () => {
    await act(() => events.insertEvent(event()));
    await reset();
    await act(() => events.editEvent(event({}, [])));
    expect(await lines()).toEqual(
      expect.arrayContaining([
        "delete Section s1",
        "delete Section-IN->Event s1->e1",
      ]),
    );
  });

  it("logs a deleted event with a full copy", async () => {
    await act(() => events.insertEvent(event()));
    await reset();
    await act(() => events.deleteEvent("e1"));
    const gone = (await logged()).find((r) => r.resource === "Event");
    expect(gone).toMatchObject({ operation: "delete", before: { title: "Jam" } });
  });

  it("logs corrections made one field at a time", async () => {
    await act(() => events.insertEvent(event()));
    await reset();
    await act(() => events.setEventCityInGraph("e1", lyon));
    await act(() => events.setEventStylesInGraph("e1", ["Popping"]));
    expect(await lines()).toEqual(
      expect.arrayContaining([
        "create Event-IN->City e1->ChIJlyon00000000000000000001",
        "delete Event-IN->City e1->ChIJosaka0000000000000000001",
        "create Style Popping",
        "create Event-STYLE->Style e1->Popping",
        "delete Event-STYLE->Style e1->Breaking",
      ]),
    );
  });

  it("logs winners, judges, team members and saves", async () => {
    await act(() => events.insertEvent(event()));
    await reset();
    await act(() => team.setSectionWinners("e1", "s1", ["u1", "u2"]));
    await act(() => team.setSectionWinners("e1", "s1", ["u2"]));
    await act(() => team.setSectionJudges("e1", "s1", ["u1"]));
    await act(() => team.addTeamMember("e1", "u2"));
    await act(() => team.removeTeamMember("e1", "u2"));
    await act(() => events.toggleSaveCypher("u2", "e1"));
    expect(await lines()).toEqual([
      "create User-JUDGE->Section u1->s1",
      "create User-SAVE->Event u2->e1",
      "create User-TEAM_MEMBER->Event u2->e1",
      "create User-WINNER->Section u1->s1",
      "create User-WINNER->Section u2->s1",
      "delete User-TEAM_MEMBER->Event u2->e1",
      "delete User-WINNER->Section u1->s1",
    ]);
  });

  it("logs a reorder, which runs in a managed transaction", async () => {
    await act(() =>
      events.insertEvent(event({}, [section(), section({ id: "s2", title: "Popping 1v1", brackets: [] })])),
    );
    await reset();
    await act(() =>
      reorder.reorderSections("e1", ["s2", "s1"]),
    );
    expect(await lines()).toEqual(["update Section s1", "update Section s2"]);
  });

  it("logs a deleted user and the links that went with them", async () => {
    await act(() => events.insertEvent(event()));
    await reset();
    await act(() => users.deleteUser("u1"));
    expect(await lines()).toEqual([
      "delete User u1",
      "delete User-CREATED->Event u1->e1",
    ]);
  });

  it("notices a node no parameter names", async () => {
    await act(() => cypher("CREATE (:Event {id: 'surprise'})"));
    const rows = await prisma.actionLogOutbox.findMany();
    expect(rows.map((row) => row.operation)).toContain("unaccounted");
  });

  it("counts nothing for a transaction rolled back", async () => {
    await act(async () => {
      const session = driver.session();
      const tx = await session.beginTransaction();
      await tx.run("CREATE (:Event {id: $id})", { id: "e9" });
      await tx.rollback();
      await session.close();
    });
    expect(await lines()).toEqual([]);
  });

  it("still logs an unlabelled write", async () => {
    await events.insertEvent(event());
    await team.addTeamMember("e1", "u2");
    expect((await logged()).length).toBeGreaterThan(0);
    const sources = await prisma.actionLogOutbox.findMany({
      distinct: ["source"],
    });
    expect(sources.map((s) => s.source)).toEqual(["system/unlabelled"]);
  });
});
