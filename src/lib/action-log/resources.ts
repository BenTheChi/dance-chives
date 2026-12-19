/**
 * What the action log leaves out, and how it names a row.
 *
 * Logging is the DEFAULT: a model added to the schema tomorrow is logged
 * without anyone remembering to ask for it. Leaving one out takes a line here.
 */

/** Not resources: login plumbing, background-job state, and the log itself. */
export const EXCLUDED_MODELS: ReadonlySet<string> = new Set([
  "Session",
  "VerificationToken",
  "Authenticator",
  "MagicLinkToken",
  "Job",
  "ActionLogOutbox",
]);

/**
 * Models not keyed on a plain `id`. Prisma's runtime model drops key
 * information, so it is repeated here; `resources.test.ts` reads the schema and
 * fails if the two disagree.
 */
const PRIMARY_KEYS: Readonly<Record<string, readonly string[]>> = {
  Account: ["provider", "providerAccountId"],
  EventCard: ["eventId"],
  SectionCard: ["sectionId"],
  UserCard: ["userId"],
  React: ["userId", "videoId"],
};

export function primaryKeyOf(model: string): readonly string[] {
  return PRIMARY_KEYS[model] ?? ["id"];
}

/** Values never written to the log, even inside a copy of a whole row. */
const SECRET_FIELD = /(password|secret|token)/i;

export function redact(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      SECRET_FIELD.test(key) && value != null ? "[redacted]" : value,
    ]),
  );
}
