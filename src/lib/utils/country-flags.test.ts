/**
 * @jest-environment node
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { COUNTRIES } from "./countries";

it("has a flag for every country", () => {
  const missing = COUNTRIES.filter(
    ({ code }) => !existsSync(join(process.cwd(), "public/flags", `${code}.svg`)),
  );
  expect(missing).toEqual([]);
});
