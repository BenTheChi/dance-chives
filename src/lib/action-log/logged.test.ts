/**
 * Every server action and API route that could change something must say who is
 * doing it. Unlabelled ones are still logged, but as "system/unlabelled", which
 * answers nothing. This reads the source, so a new one cannot be forgotten.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { runAction, setEntryWriter, type LogEntry, recordTouch } from "./action";
import { logged } from "./logged";

const mockAuth = jest.fn();
jest.mock("@/auth", () => ({ auth: () => mockAuth() }));

const root = process.cwd();
const READS = /^(get|fetch|has|check|list|revalidate)[A-Z]/;

/** Exported, and not a change to anything the log covers. */
const NOT_LOGGED: Readonly<Record<string, string>> = {
  "auth_actions.ts signInWithGoogle": "writes happen in the login adapter",
  "auth_actions.ts signOutAccount": "ends a cookie session",
  "poster/upload/route.ts POST": "stores a file, not a row",
  "events/autofill/route.ts POST": "asks an AI, saves nothing",
  "events/autofill/start/route.ts POST": "background-job state only",
  "events/autofill/cancel/[jobId]/route.ts POST": "background-job state only",
  "events/parse-playlist/route.ts POST": "asks an AI, saves nothing",
  "events/parse-playlist/start/route.ts POST": "background-job state only",
  "fetch-image/route.ts POST": "downloads an image",
  "auth/magic-link/request/route.ts POST": "login tokens only",
  "auth/test-login/route.ts POST": "signs in a test user",
  "revalidate/route.ts POST": "clears page caches",
};

function files(dir: string, match: RegExp): string[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .filter((name) => match.test(name) && !name.includes(".test."))
    .map((name) => join(root, dir, name));
}

function unlabelled(dir: string, match: RegExp, names: RegExp): string[] {
  return files(dir, match).flatMap((file) =>
    [
      ...readFileSync(file, "utf8").matchAll(
        /^export (?:async function|const) (\w+)(.*)$/gm,
      ),
    ]
      .filter(([, name, rest]) => names.test(name) && !/= logged\(/.test(rest))
      .map(([, name]) => `${relative(join(root, dir), file)} ${name}`)
      .filter((name) => !(name in NOT_LOGGED)),
  );
}

it("labels every server action that could write", () => {
  const found = unlabelled("src/lib/server_actions", /\.ts$/, /^[a-z]/).filter(
    (name) => !READS.test(name.split(" ")[1]),
  );
  expect(found).toEqual([]);
});

it("labels every API route that could write", () => {
  expect(
    unlabelled("src/app/api", /route\.ts$/, /^(POST|PUT|PATCH|DELETE)$/),
  ).toEqual([]);
});

describe("logged", () => {
  const entries: LogEntry[] = [];
  beforeEach(() => {
    entries.length = 0;
    mockAuth.mockReset();
    setEntryWriter(async (next) => void entries.push(...next));
  });
  afterAll(() => setEntryWriter(null));

  const change = (id: string) =>
    recordTouch({
      store: "postgres",
      resource: "User",
      resourceId: id,
      keyFields: ["id"],
      before: null,
      after: { id },
    });

  it("names the signed-in user", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u7" } });
    await logged("event.edit", async (id: string) => change(id))("a");
    expect(entries).toMatchObject([{ source: "user/u7", action: "event.edit" }]);
  });

  it("does not look anyone up when nothing changed", async () => {
    await logged("event.edit", async () => {})();
    expect(mockAuth).not.toHaveBeenCalled();
  });

  it("calls a visitor anonymous", async () => {
    mockAuth.mockResolvedValue(null);
    await logged("channel.submit", async () => change("a"))();
    expect(entries[0].source).toBe("user/anonymous");
  });

  it("keeps the entry when the user cannot be looked up", async () => {
    const quiet = jest.spyOn(console, "error").mockImplementation(() => {});
    mockAuth.mockRejectedValue(new Error("no session"));
    await logged("event.edit", async () => change("a"))();
    expect(entries[0].source).toBe("system/unknown");
    quiet.mockRestore();
  });

  it("credits an action called by another to the one outside", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u7" } });
    const inner = logged("tag.users", async () => change("b"));
    await runAction({ source: "user/u1", action: "event.edit" }, async () => {
      await change("a");
      await inner();
    });
    expect(entries.map((e) => [e.source, e.action])).toEqual([
      ["user/u1", "event.edit"],
      ["user/u1", "event.edit"],
    ]);
  });
});
