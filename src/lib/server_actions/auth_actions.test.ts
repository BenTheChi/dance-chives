/**
 * @jest-environment node
 *
 * Anyone can call a server action, so the ones that hand out power have to
 * check for themselves.
 */
const mockAuth = jest.fn();
const mockPrisma = {
  user: { update: jest.fn(), findUnique: jest.fn(), delete: jest.fn() },
  account: { updateMany: jest.fn() },
};

jest.mock("@/auth", () => ({
  auth: () => mockAuth(),
  signIn: jest.fn(),
  signOut: jest.fn(),
}));
jest.mock("@/lib/primsa", () => ({
  get prisma() {
    return mockPrisma;
  },
}));
jest.mock("@/db/driver", () => ({ __esModule: true, default: {} }));
jest.mock("@/db/queries/user", () => ({}));
jest.mock("@/db/queries/event", () => ({}));
jest.mock("@/db/queries/city", () => ({}));
jest.mock("@/lib/R2", () => ({}));
jest.mock("@/lib/mailerlite", () => ({}));
jest.mock("@/lib/utils/admin-user", () => ({}));
jest.mock("next/cache", () => ({}));
jest.mock("next/navigation", () => ({}));

import * as actions from "./auth_actions";

const CALLERS: [string, unknown][] = [
  ["a visitor", null],
  ["a base user", { user: { id: "u1", auth: 0 } }],
  ["a creator", { user: { id: "u1", auth: 1 } }],
  ["a moderator", { user: { id: "u1", auth: 2 } }],
];

beforeEach(() => jest.clearAllMocks());

describe.each(CALLERS)("%s", (_who, session) => {
  beforeEach(() => mockAuth.mockResolvedValue(session));

  it("cannot change an access level", async () => {
    const result = await actions.updateUserAuthLevel("u1", 4);
    expect(result.success).toBe(false);
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });

  it("cannot merge accounts", async () => {
    await expect(
      actions.executeAccountMerge({ sourceUserId: "u1", targetUserId: "u2" }),
    ).rejects.toThrow("Only an admin");
    expect(mockPrisma.account.updateMany).not.toHaveBeenCalled();
  });
});

it("lets an admin change an access level", async () => {
  mockAuth.mockResolvedValue({ user: { id: "a1", auth: 3 } });
  mockPrisma.user.update.mockResolvedValue({ id: "u1", auth: 2 });
  const result = await actions.updateUserAuthLevel("u1", 2);
  expect(result.success).toBe(true);
});

it("offers no way to set your own level", () => {
  expect(actions).not.toHaveProperty("updateMyAuthLevel");
});
