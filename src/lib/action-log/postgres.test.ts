/**
 * @jest-environment node
 *
 * Runs against a real, disposable Postgres: what is under test is what Prisma
 * actually sends and returns, which a mock would only assert back at us.
 * `npm run test:action-log` starts one; without it these are skipped.
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { runAction, setEntryWriter } from "./action";
import { outboxWriter, rawWrite, withActionLog } from "./postgres";

const url = process.env.ACTION_LOG_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite("action log on Postgres", () => {
  let pool: Pool;
  let base: PrismaClient;
  let db: PrismaClient;

  beforeAll(() => {
    pool = new Pool({ connectionString: url });
    base = new PrismaClient({ adapter: new PrismaPg(pool) });
    db = withActionLog(base);
    setEntryWriter(outboxWriter(base));
  });

  beforeEach(async () => {
    delete process.env.ACTION_LOG_STRICT;
    await base.eventCard.deleteMany();
    await base.user.deleteMany();
    await base.actionLogOutbox.deleteMany();
  });

  afterAll(async () => {
    await base.$disconnect();
    await pool.end();
  });

  const entries = () =>
    base.actionLogOutbox.findMany({ orderBy: { resourceId: "asc" } });
  const act = <T>(work: () => Promise<T>) =>
    runAction({ source: "user/u1", action: "test" }, work);
  const newUser = (id: string, name = "Ana") => ({
    id,
    name,
    email: `${id}@example.com`,
  });

  it("logs a created user with who did it", async () => {
    await act(() => db.user.create({ data: newUser("a") }));
    const [entry, ...rest] = await entries();
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      source: "user/u1",
      store: "postgres",
      resource: "User",
      resourceId: "a",
      operation: "create",
      before: null,
      after: { name: "Ana" },
    });
  });

  it("logs old and new values of an update", async () => {
    await base.user.create({ data: newUser("a") });
    await act(() =>
      db.user.update({ where: { id: "a" }, data: { name: "Bo" } }),
    );
    const [entry] = await entries();
    expect(entry.operation).toBe("update");
    expect(entry.changes).toMatchObject({ name: { old: "Ana", new: "Bo" } });
  });

  it("keeps a full copy of a deleted row", async () => {
    await base.user.create({ data: newUser("a") });
    await act(() => db.user.delete({ where: { id: "a" } }));
    const [entry] = await entries();
    expect(entry).toMatchObject({
      operation: "delete",
      before: { name: "Ana" },
      after: null,
    });
  });

  it("logs each row of the bulk operations, and still returns a count", async () => {
    const made = await act(() =>
      db.user.createMany({ data: [newUser("a"), newUser("b")] }),
    );
    expect(made).toEqual({ count: 2 });
    await act(() => db.user.updateMany({ data: { name: "Cy" } }));
    await act(() => db.user.deleteMany());
    const ops = (await entries()).map((e) => `${e.operation}:${e.resourceId}`);
    expect(ops.sort()).toEqual([
      "create:a",
      "create:b",
      "delete:a",
      "delete:b",
      "update:a",
      "update:b",
    ]);
  });

  it("tells an upsert that created from one that updated", async () => {
    const upsert = (name: string) =>
      act(() =>
        db.user.upsert({
          where: { id: "a" },
          create: newUser("a", name),
          update: { name },
        }),
      );
    await upsert("Ana");
    await upsert("Bo");
    expect((await entries()).map((e) => e.operation).sort()).toEqual([
      "create",
      "update",
    ]);
  });

  it("does not widen the caller's select", async () => {
    const result = await act(() =>
      db.user.create({ data: newUser("a"), select: { name: true } }),
    );
    expect(result).toEqual({ name: "Ana" });
    expect((await entries())[0].resourceId).toBe("a");
  });

  it("groups a whole action, and logs nothing for a net no-op", async () => {
    await act(async () => {
      await db.user.create({ data: newUser("a") });
      await db.user.create({ data: newUser("b") });
      await db.user.create({ data: newUser("c") });
      await db.user.delete({ where: { id: "c" } });
    });
    const all = await entries();
    expect(all.map((e) => e.resourceId)).toEqual(["a", "b"]);
    expect(new Set(all.map((e) => e.actionId)).size).toBe(1);
  });

  it("keeps what did change when the action fails afterwards", async () => {
    await expect(
      act(async () => {
        await db.user.create({ data: newUser("a") });
        throw new Error("later step failed");
      }),
    ).rejects.toThrow("later step failed");
    expect(await entries()).toHaveLength(1);
  });

  it("logs a write nobody labelled, and refuses it in strict mode", async () => {
    await db.user.create({ data: newUser("a") });
    expect((await entries())[0].source).toBe("system/unlabelled");

    process.env.ACTION_LOG_STRICT = "1";
    await expect(db.user.create({ data: newUser("b") })).rejects.toThrow(
      "outside runAction",
    );
    expect(await base.user.count()).toBe(1);
  });

  it("reports raw SQL that writes without saying what", async () => {
    await base.user.create({ data: newUser("a") });
    await act(
      () => db.$queryRaw`UPDATE "User" SET name = 'Raw' RETURNING id`,
    );
    expect((await entries())[0].operation).toBe("unaccounted");
  });

  it("logs declared raw SQL like any other write", async () => {
    await base.user.create({ data: newUser("a") });
    await act(() =>
      rawWrite(
        { resource: "User", read: () => base.user.findMany() },
        async () => db.$executeRaw`UPDATE "User" SET name = 'Raw'`,
      ),
    );
    const [entry, ...rest] = await entries();
    expect(rest).toEqual([]);
    expect(entry.changes).toMatchObject({ name: { old: "Ana", new: "Raw" } });
  });

  it("never fails the edit because the log could not be written", async () => {
    const quiet = jest.spyOn(console, "error").mockImplementation(() => {});
    setEntryWriter(async () => {
      throw new Error("outbox is down");
    });
    await act(() => db.user.create({ data: newUser("a") }));
    expect(await base.user.count()).toBe(1);
    setEntryWriter(outboxWriter(base));
    quiet.mockRestore();
  });
});
