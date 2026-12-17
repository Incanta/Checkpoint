// Tests for the billing router's plan-changing procedures (changeTier,
// startTrial, resumeSubscription): with Stripe on, the org's tier only
// changes alongside its Stripe subscription.

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import type Stripe from "stripe";
import { createTestDb, type TestDb } from "../harness/db";
import { makeOrg, makeUser } from "../harness/fixtures";
import {
  enableLicenseManager,
  resetGates,
  setStripeClient,
} from "../harness/gates";
import { createStripeMock, type MockStripe } from "../harness/stripe-mock";
import { setConfig } from "../harness/config";
import { makeAppCaller } from "../../harness/caller";

describe("billing.changeTier", () => {
  let testDb: TestDb;
  let stripe: MockStripe;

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
    enableLicenseManager();
    stripe = createStripeMock();
    setStripeClient(stripe as unknown as Stripe);
  });

  afterEach(() => {
    resetGates();
  });

  async function setup(
    opts: Parameters<typeof makeOrg>[1] = {},
    role: "ADMIN" | "BILLING" | "MEMBER" = "ADMIN",
  ) {
    const user = await makeUser(testDb.client);
    const org = await makeOrg(testDb.client, { tier: "BASIC", ...opts });
    await testDb.client.orgUser.create({
      data: { orgId: org.id, userId: user.id, role },
    });
    await testDb.client.license.create({
      data: {
        key: `lic_${org.id}`,
        secretHash: "x",
        tier: "BASIC",
        orgId: org.id,
      },
    });
    const caller = await makeAppCaller({ asUser: user });
    return { user, org, caller };
  }

  async function tiers(orgId: string) {
    const org = await testDb.client.org.findUniqueOrThrow({
      where: { id: orgId },
    });
    const license = await testDb.client.license.findFirstOrThrow({
      where: { orgId },
    });
    return {
      org: org.subscriptionTier,
      scheduled: org.scheduledTier,
      license: license.tier,
    };
  }

  function basicSubscription() {
    stripe.subscriptions.retrieve.mockResolvedValue({
      id: "sub_x",
      items: {
        data: [
          { id: "si_w", price: { id: "price_cloud_basic_write" } },
          { id: "si_r", price: { id: "price_cloud_basic_read" } },
          { id: "si_s", price: { id: "price_cloud_storage" } },
        ],
      },
    });
  }

  it("refuses an upgrade when the org has no Stripe subscription", async () => {
    const { org, caller } = await setup({ stripeSubscriptionId: null });
    await expect(
      caller.billing.changeTier({ orgId: org.id, tier: "STUDIO" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await tiers(org.id)).toEqual({
      org: "BASIC",
      scheduled: null,
      license: "BASIC",
    });
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it("refuses a scheduled upgrade when the org has no Stripe subscription", async () => {
    const { org, caller } = await setup({ stripeSubscriptionId: null });
    await expect(
      caller.billing.changeTier({
        orgId: org.id,
        tier: "STUDIO",
        schedule: true,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await tiers(org.id)).scheduled).toBeNull();
  });

  it("leaves the tier unchanged and returns an error when Stripe update throws", async () => {
    const { org, caller } = await setup();
    basicSubscription();
    stripe.subscriptions.update.mockRejectedValue(new Error("card_declined"));
    await expect(
      caller.billing.changeTier({ orgId: org.id, tier: "STUDIO" }),
    ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(await tiers(org.id)).toEqual({
      org: "BASIC",
      scheduled: null,
      license: "BASIC",
    });
  });

  it("leaves the tier unchanged when retrieving the subscription throws", async () => {
    const { org, caller } = await setup();
    stripe.subscriptions.retrieve.mockRejectedValue(new Error("network"));
    await expect(
      caller.billing.changeTier({ orgId: org.id, tier: "PRO" }),
    ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect((await tiers(org.id)).org).toBe("BASIC");
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it("leaves the tier unchanged when the new tier has no prices configured", async () => {
    const { org, caller } = await setup();
    basicSubscription();
    setConfig("stripe.prices.cloud.studio-write", "");
    setConfig("stripe.prices.cloud.studio-read", "");
    await expect(
      caller.billing.changeTier({ orgId: org.id, tier: "STUDIO" }),
    ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect((await tiers(org.id)).org).toBe("BASIC");
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it("upgrades the org, its license, and the Stripe subscription on success", async () => {
    const { org, caller } = await setup({ stripeSubscriptionId: "sub_x" });
    basicSubscription();
    const res = await caller.billing.changeTier({
      orgId: org.id,
      tier: "STUDIO",
    });
    expect(res).toEqual({ success: true, tier: "STUDIO", scheduled: false });
    expect(await tiers(org.id)).toEqual({
      org: "STUDIO",
      scheduled: null,
      license: "STUDIO",
    });
    expect(stripe.subscriptions.update).toHaveBeenCalledWith(
      "sub_x",
      expect.objectContaining({
        items: [
          { id: "si_w", price: "price_cloud_studio_write" },
          { id: "si_r", price: "price_cloud_studio_read" },
          { id: "si_s", price: "price_cloud_storage" },
        ],
        metadata: { tier: "STUDIO" },
      }),
    );
  });

  it("schedules a downgrade for an org with a subscription", async () => {
    const { org, caller } = await setup({ tier: "STUDIO" });
    const res = await caller.billing.changeTier({
      orgId: org.id,
      tier: "BASIC",
    });
    expect(res.scheduled).toBe(true);
    const row = await testDb.client.org.findUniqueOrThrow({
      where: { id: org.id },
    });
    expect(row.subscriptionTier).toBe("STUDIO");
    expect(row.scheduledTier).toBe("BASIC");
  });

  it("is unavailable with Stripe off and leaves the tier unchanged", async () => {
    const { org, caller } = await setup({ stripeSubscriptionId: null });
    setConfig("stripe.enabled", false);
    await expect(
      caller.billing.changeTier({ orgId: org.id, tier: "STUDIO" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await tiers(org.id)).org).toBe("BASIC");
  });

  it("refuses a MEMBER", async () => {
    const { org, caller } = await setup({}, "MEMBER");
    await expect(
      caller.billing.changeTier({ orgId: org.id, tier: "STUDIO" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  describe("startTrial", () => {
    it("refuses an org with no Stripe subscription", async () => {
      const { org, caller } = await setup({ stripeSubscriptionId: null });
      await expect(
        caller.billing.startTrial({ orgId: org.id, tier: "BASIC" }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      const row = await testDb.client.org.findUniqueOrThrow({
        where: { id: org.id },
      });
      expect(row.subscriptionStatus).toBe("ACTIVE");
    });

    it("refuses a tier other than the org's current one", async () => {
      const { org, caller } = await setup();
      await expect(
        caller.billing.startTrial({ orgId: org.id, tier: "STUDIO" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((await tiers(org.id)).org).toBe("BASIC");
    });

    it("starts a trial on the current tier for a subscribed org", async () => {
      const { org, caller } = await setup();
      const res = await caller.billing.startTrial({
        orgId: org.id,
        tier: "BASIC",
      });
      expect(res.success).toBe(true);
      const row = await testDb.client.org.findUniqueOrThrow({
        where: { id: org.id },
      });
      expect(row.subscriptionStatus).toBe("TRIAL");
      expect(row.subscriptionTier).toBe("BASIC");
    });
  });

  describe("resumeSubscription", () => {
    it("refuses a suspended org with no Stripe subscription", async () => {
      const { org, caller } = await setup({
        stripeSubscriptionId: null,
        status: "SUSPENDED",
      });
      await expect(
        caller.billing.resumeSubscription({ orgId: org.id }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      const row = await testDb.client.org.findUniqueOrThrow({
        where: { id: org.id },
      });
      expect(row.subscriptionStatus).toBe("SUSPENDED");
    });
  });
});
