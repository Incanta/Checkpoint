// Tests for `auth` router: devLogin, and the absence of public
// account-existence lookups.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { TRPCError } from "@trpc/server";
import { createTestDb, type TestDb } from "../harness/db";
import { makeUser } from "../harness/fixtures";
import { makeAppCaller } from "../harness/caller";
import { setConfig } from "../harness/config";

describe("auth router", () => {
  let testDb: TestDb;

  beforeAll(async () => {
    testDb = await createTestDb();
    globalThis.__checkpointTestDb = testDb.client;
  }, 120_000);

  afterAll(async () => {
    await testDb.teardown();
    delete globalThis.__checkpointTestDb;
  });

  beforeEach(async () => {
    await testDb.reset();
  });

  describe("account-existence oracles", () => {
    it("exposes no public procedure that reveals registered emails or usernames", async () => {
      await makeUser(testDb.client, {
        email: "taken@test.local",
        username: "taken",
      });
      const caller = await makeAppCaller();
      const auth = caller.auth as unknown as Record<
        string,
        (input: unknown) => Promise<unknown>
      >;
      await expect(
        auth.checkEmail!({ email: "taken@test.local" }),
      ).rejects.toThrow();
      await expect(auth.checkUsername!({ username: "taken" })).rejects.toThrow();
    });
  });

  describe("devLogin", () => {
    it("creates a fresh user and mints an api token when auth.dev.allow-dev-login is on", async () => {
      const caller = await makeAppCaller();
      const res = await caller.auth.devLogin({
        email: "newbie@test.local",
        tokenName: "ci",
      });
      expect(res.apiToken).toMatch(/^[a-f0-9]{64}$/);
      expect(res.user.email).toBe("newbie@test.local");

      // User and token actually persisted.
      const userRow = await testDb.client.user.findUniqueOrThrow({
        where: { email: "newbie@test.local" },
      });
      const tokens = await testDb.client.apiToken.findMany({
        where: { userId: userRow.id },
      });
      expect(tokens).toHaveLength(1);
      expect(tokens[0]?.token).toBe(res.apiToken);
      expect(tokens[0]?.name).toBe("ci");
    });

    it("re-uses an existing user instead of duplicating", async () => {
      const existing = await makeUser(testDb.client, {
        email: "returning@test.local",
      });
      const caller = await makeAppCaller();
      const res = await caller.auth.devLogin({
        email: "returning@test.local",
      });
      expect(res.user.id).toBe(existing.id);

      const userCount = await testDb.client.user.count({
        where: { email: "returning@test.local" },
      });
      expect(userCount).toBe(1);
    });

    it("rejects with FORBIDDEN when dev login is disabled", async () => {
      setConfig("auth.dev.allow-dev-login", false);
      const caller = await makeAppCaller();
      await expect(
        caller.auth.devLogin({ email: "blocked@test.local" }),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
      } satisfies Partial<TRPCError>);
    });

    it("rejects with FORBIDDEN and mints nothing on an instance with a live Stripe key", async () => {
      setConfig("stripe.secret-key", "sk_live_realmoney");
      const caller = await makeAppCaller();
      await expect(
        caller.auth.devLogin({ email: "victim@test.local" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await testDb.client.apiToken.count()).toBe(0);
    });

    it("rejects with FORBIDDEN when stripe.environment is production", async () => {
      setConfig("stripe.environment", "production");
      const caller = await makeAppCaller();
      await expect(
        caller.auth.devLogin({ email: "victim@test.local" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("stores the deviceCode when provided", async () => {
      const caller = await makeAppCaller();
      await caller.auth.devLogin({
        email: "device@test.local",
        deviceCode: "test-device-123",
      });
      const token = await testDb.client.apiToken.findFirstOrThrow({
        where: { deviceCode: "test-device-123" },
      });
      expect(token.deviceCode).toBe("test-device-123");
    });
  });
});
