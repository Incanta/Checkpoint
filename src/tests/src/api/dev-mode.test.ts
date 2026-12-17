// Tests for the dev-tools guard (src/app/src/server/dev-mode.ts) and the
// authorization on the billingDev router it protects.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import {
  evaluateDevMode,
  getDevModeVerdict,
  checkDevModeAtStartup,
  isDevModeAllowedSync,
  assertDevModeAllowed,
} from "~/server/dev-mode";
import { TimeManager } from "~/server/time";
import { createTestDb, type TestDb } from "../harness/db";
import { makeUser, makeOrg } from "../harness/fixtures";
import { makeAppCaller } from "../harness/caller";
import { setConfig } from "../harness/config";

describe("evaluateDevMode", () => {
  const base = {
    devLoginEnabled: true,
    stripeSecretKey: "sk_test_abc",
    stripeEnvironment: "sandbox",
  };

  it("allows the dev tools with the switch on and sandbox Stripe", () => {
    expect(evaluateDevMode(base)).toEqual({
      allowed: true,
      misconfigured: false,
      reason: null,
    });
  });

  it("allows the dev tools with the switch on and no Stripe config (CI)", () => {
    expect(
      evaluateDevMode({
        devLoginEnabled: true,
        stripeSecretKey: "",
        stripeEnvironment: undefined,
      }).allowed,
    ).toBe(true);
  });

  it("refuses without flagging misconfiguration when the switch is off", () => {
    const v = evaluateDevMode({ ...base, devLoginEnabled: false });
    expect(v.allowed).toBe(false);
    expect(v.misconfigured).toBe(false);
  });

  it("refuses and flags a live secret key", () => {
    const v = evaluateDevMode({ ...base, stripeSecretKey: "sk_live_123" });
    expect(v).toMatchObject({ allowed: false, misconfigured: true });
  });

  it("refuses and flags a live restricted key, ignoring whitespace", () => {
    const v = evaluateDevMode({ ...base, stripeSecretKey: "  rk_live_123 " });
    expect(v).toMatchObject({ allowed: false, misconfigured: true });
  });

  it("refuses and flags stripe.environment production, any case", () => {
    const v = evaluateDevMode({ ...base, stripeEnvironment: "Production" });
    expect(v).toMatchObject({ allowed: false, misconfigured: true });
  });

  it("does not flag a live key when the switch is off", () => {
    const v = evaluateDevMode({
      ...base,
      devLoginEnabled: false,
      stripeSecretKey: "sk_live_123",
    });
    expect(v).toMatchObject({ allowed: false, misconfigured: false });
  });
});

describe("dev-mode config wiring", () => {
  it("is allowed under the test config", async () => {
    expect((await getDevModeVerdict()).allowed).toBe(true);
    expect(isDevModeAllowedSync()).toBe(true);
    expect(await checkDevModeAtStartup()).toBeNull();
    await expect(assertDevModeAllowed()).resolves.toBeUndefined();
  });

  it("refuses when the switch is missing from config", async () => {
    setConfig("auth.dev.allow-dev-login", null);
    expect((await getDevModeVerdict()).allowed).toBe(false);
    expect(await checkDevModeAtStartup()).toBeNull();
    await expect(assertDevModeAllowed()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("blocks startup and the tools with a live key", async () => {
    setConfig("stripe.secret-key", "sk_live_abc");
    expect(await checkDevModeAtStartup()).toMatch(/Refusing to start/);
    expect(isDevModeAllowedSync()).toBe(false);
    await expect(assertDevModeAllowed()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("TimeManager.setDay refuses when the tools are refused", () => {
    setConfig("stripe.environment", "production");
    expect(() => TimeManager.setDay(2026, 1, 1)).toThrow(/dev mode/);
    expect(TimeManager.isSimulated()).toBe(false);
  });
});

describe("billingDev authorization", () => {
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

  async function twoOrgs() {
    const alice = await makeUser(testDb.client);
    const mallory = await makeUser(testDb.client);
    const aliceOrg = await makeOrg(testDb.client, { ownerId: alice.id });
    const malloryOrg = await makeOrg(testDb.client, { ownerId: mallory.id });
    return { alice, mallory, aliceOrg, malloryOrg };
  }

  it("refuses setOrgDates on another user's org", async () => {
    const { mallory, aliceOrg } = await twoOrgs();
    const caller = await makeAppCaller({ asUser: mallory });
    await expect(
      caller.billingDev.setOrgDates({
        orgId: aliceOrg.id,
        subscriptionStatus: "SUSPENDED",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const row = await testDb.client.org.findUniqueOrThrow({
      where: { id: aliceOrg.id },
    });
    expect(row.subscriptionStatus).not.toBe("SUSPENDED");
  });

  it("refuses setOrgDates to a plain MEMBER of the org", async () => {
    const { aliceOrg } = await twoOrgs();
    const bob = await makeUser(testDb.client);
    await testDb.client.orgUser.create({
      data: { orgId: aliceOrg.id, userId: bob.id, role: "MEMBER" },
    });
    const caller = await makeAppCaller({ asUser: bob });
    await expect(
      caller.billingDev.setOrgDates({
        orgId: aliceOrg.id,
        subscriptionStatus: "SUSPENDED",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets an org ADMIN use setOrgDates on their own org", async () => {
    const { alice, aliceOrg } = await twoOrgs();
    const caller = await makeAppCaller({ asUser: alice });
    const res = await caller.billingDev.setOrgDates({
      orgId: aliceOrg.id,
      subscriptionStatus: "SUSPENDED",
    });
    expect(res.subscriptionStatus).toBe("SUSPENDED");
  });

  it("lets a checkpointAdmin use setOrgDates on any org", async () => {
    const { aliceOrg } = await twoOrgs();
    const admin = await makeUser(testDb.client, { checkpointAdmin: true });
    const caller = await makeAppCaller({ asUser: admin });
    const res = await caller.billingDev.setOrgDates({
      orgId: aliceOrg.id,
      subscriptionStatus: "PAST_DUE",
    });
    expect(res.subscriptionStatus).toBe("PAST_DUE");
  });

  it("refuses listInvoices and setInvoiceStatus on another user's org", async () => {
    const { mallory, aliceOrg } = await twoOrgs();
    const invoice = await testDb.client.invoice.create({
      data: {
        orgId: aliceOrg.id,
        year: 2026,
        month: 1,
        status: "ISSUED",
        subtotalCents: 0,
        totalCents: 0,
      },
    });
    const caller = await makeAppCaller({ asUser: mallory });
    await expect(
      caller.billingDev.listInvoices({ orgId: aliceOrg.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.billingDev.setInvoiceStatus({
        invoiceId: invoice.id,
        status: "PAID",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const row = await testDb.client.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
    });
    expect(row.status).toBe("ISSUED");
  });

  it("refuses instance-wide tools to non-admins and allows checkpointAdmins", async () => {
    const { alice } = await twoOrgs();
    const user = await makeAppCaller({ asUser: alice });
    await expect(user.billingDev.listOrgs()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      user.billingDev.setSimulatedDay({ year: 2026, month: 2, day: 3 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(user.billingDev.triggerDailyChecks()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(TimeManager.isSimulated()).toBe(false);

    const admin = await makeUser(testDb.client, { checkpointAdmin: true });
    const adminCaller = await makeAppCaller({ asUser: admin });
    const orgs = await adminCaller.billingDev.listOrgs();
    expect(orgs.length).toBe(2);
  });

  it("refuses everything, even to a checkpointAdmin, with a live Stripe key", async () => {
    const { aliceOrg } = await twoOrgs();
    const admin = await makeUser(testDb.client, { checkpointAdmin: true });
    setConfig("stripe.secret-key", "sk_live_abc");
    const caller = await makeAppCaller({ asUser: admin });
    await expect(caller.billingDev.listOrgs()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller.billingDev.setOrgDates({
        orgId: aliceOrg.id,
        subscriptionStatus: "SUSPENDED",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses everything when dev login is off", async () => {
    const admin = await makeUser(testDb.client, { checkpointAdmin: true });
    setConfig("auth.dev.allow-dev-login", false);
    const caller = await makeAppCaller({ asUser: admin });
    await expect(caller.billingDev.getTimeInfo()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });
});
