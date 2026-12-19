import { readFileSync } from "node:fs";
import { join } from "node:path";
import { primaryKeyOf, redact } from "./resources";

/** Every model's key, read from the schema rather than trusted from memory. */
function keysFromSchema(): [string, string[]][] {
  const schema = readFileSync(
    join(process.cwd(), "prisma/schema.prisma"),
    "utf8",
  );
  return [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)].map(
    ([, name, body]) => {
      const composite = body.match(/@@id\(\[([^\]]+)\]/);
      if (composite) return [name, composite[1].split(",").map((s) => s.trim())];
      const single = body.match(/^\s*(\w+)\s+.*@id\b/m);
      return [name, single ? [single[1]] : []];
    },
  );
}

describe("primaryKeyOf", () => {
  const excluded = new Set(["Session", "VerificationToken", "Authenticator"]);
  const models = keysFromSchema().filter(([name]) => !excluded.has(name));

  it("reads the schema", () => expect(models.length).toBeGreaterThan(20));

  it.each(models)("matches the schema for %s", (name, key) => {
    expect(primaryKeyOf(name)).toEqual(key);
  });
});

it("never lets a secret through in a copied row", () => {
  expect(
    redact({ id: "1", access_token: "abc", password: "x", refresh_token: null }),
  ).toEqual({
    id: "1",
    access_token: "[redacted]",
    password: "[redacted]",
    refresh_token: null,
  });
});
