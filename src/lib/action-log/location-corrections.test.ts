/**
 * @jest-environment node
 *
 * City and country corrections, and undoing them, against a disposable Neo4j
 * and Postgres. The two stores and the log all have to agree afterwards.
 * `npm run test:action-log`; skipped without the databases.
 */
import type { Driver } from "neo4j-driver";
import type { PrismaClient } from "@prisma/client";
import type { City } from "@/types/city";

jest.mock("@/lib/google-places", () => ({}));
jest.mock("@/auth", () => ({
  auth: async () => ({ user: { id: "member", auth: 2 } }),
}));
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}));

const ready =
  process.env.ACTION_LOG_TEST_DATABASE_URL &&
  process.env.ACTION_LOG_TEST_NEO4J_URI;
const suite = ready ? describe : describe.skip;

const hcmc: City = {
  id: "ChIJhcmc00000000000000000001",
  name: "Ho Chi Minh City",
  countryCode: "VN",
  region: "Ho Chi Minh",
  timezone: "Asia/Ho_Chi_Minh",
  latitude: 10.8,
  longitude: 106.6,
  slug: "ho-chi-minh-city-vn",
};
const NOWHERE = {
  cityId: "unknown",
  cityName: "Unknown",
  region: null,
  eventTimezone: "UTC",
};

jest.setTimeout(30000);

suite("location corrections", () => {
  let driver: Driver;
  let prisma: PrismaClient;
  let actions: typeof import("@/lib/server_actions/contribution_actions");

  const cypher = async (query: string) => {
    const session = driver.session();
    try {
      return (await session.run(query)).records;
    } finally {
      await session.close();
    }
  };
  const clear = async () => {
    await cypher("MATCH (n) DETACH DELETE n");
    await prisma.contribution.deleteMany();
    await prisma.eventCard.deleteMany();
    await prisma.user.deleteMany();
    await prisma.city.deleteMany();
    await prisma.actionLogOutbox.deleteMany();
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.ACTION_LOG_TEST_DATABASE_URL;
    process.env.NEO4J_URI = process.env.ACTION_LOG_TEST_NEO4J_URI;
    process.env.NEO4J_USERNAME = "neo4j";
    process.env.NEO4J_PASSWORD = "dev_password";
    jest.spyOn(console, "log").mockImplementation(() => {});
    // The manager's tables are not in this schema, so raising its flag fails.
    jest.spyOn(console, "error").mockImplementation(() => {});
    driver = (await import("@/db/driver")).default;
    prisma = (await import("@/lib/primsa")).prisma;
    actions = await import("@/lib/server_actions/contribution_actions");
  });

  beforeEach(async () => {
    await clear();
    await prisma.user.create({ data: { id: "member", email: "m@test.local" } });
    await prisma.city.create({ data: hcmc as never });
    await cypher(`CREATE (p:City {id: 'unknown', name: 'Unknown'})
                  CREATE (:Event {id: 'placed'})-[:IN]->(p)
                  CREATE (:Event {id: 'bare'})`);
    for (const eventId of ["placed", "bare"]) {
      await prisma.eventCard.create({
        data: { eventId, title: eventId, status: "visible", ...NOWHERE },
      });
    }
    await prisma.actionLogOutbox.deleteMany();
  });

  afterAll(async () => {
    await clear();
    await driver.close();
    await prisma.$disconnect();
  });

  const card = (eventId: string) =>
    prisma.eventCard.findUnique({
      where: { eventId },
      select: {
        cityId: true,
        cityName: true,
        region: true,
        countryCode: true,
        eventTimezone: true,
      },
    });
  const places = async (eventId: string) =>
    (
      await cypher(
        `MATCH (:Event {id: '${eventId}'})-[:IN]->(p)
         RETURN coalesce(p.code, p.id) AS at ORDER BY at`,
      )
    ).map((r) => r.get("at"));
  const ok = (result: { status: number; contributionId?: string }) => {
    expect(result).toMatchObject({ status: 200 });
    return result.contributionId as string;
  };

  it.each([
    ["placed", ["unknown"]],
    ["bare", []],
  ])("sets a country, then a city, then undoes both: %s", async (id, start) => {
    const country = ok(await actions.applyCountryCorrection(id, "JP"));
    expect(await card(id)).toEqual({ ...NOWHERE, countryCode: "JP" });
    expect(await places(id)).toEqual(["JP", ...start]);

    const city = ok(await actions.applyCityCorrection(id, hcmc));
    expect(await card(id)).toMatchObject({ cityId: hcmc.id, countryCode: "VN" });
    expect(await places(id)).toEqual([hcmc.id, "VN"]);

    expect(await actions.applyCountryCorrection(id, "FR")).toMatchObject({
      status: 409,
    });

    ok(await actions.revertContribution(city));
    expect(await card(id)).toEqual({ ...NOWHERE, countryCode: "JP" });
    expect(await places(id)).toEqual(["JP", ...start]);

    ok(await actions.revertContribution(country));
    expect(await card(id)).toEqual({ ...NOWHERE, countryCode: null });
    expect(await places(id)).toEqual(start);

    // The shared placeholder must never end up in a country.
    expect(
      await cypher("MATCH (:City {id: 'unknown'})-[:IN]->(c) RETURN c"),
    ).toHaveLength(0);
    const missed = await prisma.actionLogOutbox.findMany({
      where: { operation: "unaccounted", store: "neo4j" },
    });
    expect(missed).toEqual([]);
  });

  it("undoes a city recorded before the country was kept with it", async () => {
    ok(await actions.applyCountryCorrection("placed", "VN"));
    const city = ok(await actions.applyCityCorrection("placed", hcmc));
    await prisma.contribution.update({
      where: { id: city },
      data: { oldValue: { id: "unknown", name: "Unknown" } },
    });

    ok(await actions.revertContribution(city));
    expect(await card("placed")).toEqual({ ...NOWHERE, countryCode: "VN" });
    expect(await places("placed")).toEqual(["VN", "unknown"]);
  });
});
