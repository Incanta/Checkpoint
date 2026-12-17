// Tests for the org-scoped license procedures: getEffectiveTier and
// checkFeature answer only for members of the org (or checkpointAdmins).

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import { createTestDb, type TestDb } from "../harness/db";
import { makeUser, makeOrg } from "../harness/fixtures";
import { makeAppCaller } from "../harness/caller";

vi.mock("~/server/license-client", () => ({
  assertFeature: vi.fn().mockResolvedValue(undefined),
  initLicenseClient: vi.fn().mockResolvedValue(undefined),
  getInstanceTier: vi.fn().mockReturnValue("INCANTA"),
  getEffectiveTier: vi.fn().mockResolvedValue("STUDIO"),
}));

describe("license router org scoping", () => {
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

  async function orgWithMember(role: "ADMIN" | "MEMBER" | "BILLING") {
    const member = await makeUser(testDb.client);
    const org = await makeOrg(testDb.client, {
      ownerId: member.id,
      ownerRole: role,
    });
    return { member, org };
  }

  it("refuses getEffectiveTier to a non-member", async () => {
    const { org } = await orgWithMember("ADMIN");
    const outsider = await makeUser(testDb.client);
    const caller = await makeAppCaller({ asUser: outsider });
    await expect(
      caller.license.getEffectiveTier({ orgId: org.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses checkFeature to a non-member", async () => {
    const { org } = await orgWithMember("ADMIN");
    const outsider = await makeUser(testDb.client);
    const caller = await makeAppCaller({ asUser: outsider });
    await expect(
      caller.license.checkFeature({ orgId: org.id, feature: "teamSync" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses checkFeature without a session", async () => {
    const { org } = await orgWithMember("ADMIN");
    const caller = await makeAppCaller();
    await expect(
      caller.license.checkFeature({ orgId: org.id, feature: "teamSync" }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("refuses getEffectiveTier for an org id that does not exist", async () => {
    const user = await makeUser(testDb.client);
    const caller = await makeAppCaller({ asUser: user });
    await expect(
      caller.license.getEffectiveTier({ orgId: "no-such-org" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("answers a plain MEMBER", async () => {
    const { member, org } = await orgWithMember("MEMBER");
    const caller = await makeAppCaller({ asUser: member });
    const res = await caller.license.getEffectiveTier({ orgId: org.id });
    expect(res.tier).toBe("STUDIO");
    expect(res.features).toContain("dataReplicas");
    expect(
      await caller.license.checkFeature({ orgId: org.id, feature: "teamSync" }),
    ).toBe(true);
  });

  it("answers a checkpointAdmin who is not a member", async () => {
    const { org } = await orgWithMember("ADMIN");
    const admin = await makeUser(testDb.client, { checkpointAdmin: true });
    const caller = await makeAppCaller({ asUser: admin });
    const res = await caller.license.getEffectiveTier({ orgId: org.id });
    expect(res.tier).toBe("STUDIO");
  });
});
