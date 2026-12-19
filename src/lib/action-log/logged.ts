/**
 * Labels a server action or API route: everything it changes is logged as one
 * action, by whoever is signed in.
 *
 *   export const editEvent = logged("event.edit", async function editEvent(...) {
 *
 * `logged.test.ts` fails when an exported action or route that could write is
 * added without it.
 */

import { runAction } from "./action";

/** Loaded when needed: `@/auth` itself imports the logged Prisma client. */
async function signedInUser(): Promise<string> {
  const { auth } = await import("@/auth");
  const session = await auth();
  return session?.user?.id ? `user/${session.user.id}` : "user/anonymous";
}

export function logged<A extends unknown[], R>(
  action: string,
  work: (...args: A) => Promise<R>,
  source: string | (() => Promise<string>) = signedInUser,
): (...args: A) => Promise<R> {
  return async (...args: A) =>
    runAction({ source, action }, () => work(...args));
}
