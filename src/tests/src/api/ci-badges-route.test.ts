/**
 * The generic-CI badge endpoint (POST /api/ci/badges) resolves `org/repo`
 * names and repo ids for callers holding an API token. A caller who cannot
 * read a repo must get the same answer for it as for a repo that does not
 * exist, so the endpoint cannot be used to probe private repo names.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";

import { createTestDb, type TestDb } from "../harness/db";
import {
  makeApiToken,
  makeOrg,
  makeRepo,
  makeUser,
  type TestOrg,
  type TestRepo,
  type TestUser,
} from "../harness/fixtures";

describe("POST /api/ci/badges", () => {
  let testDb: TestDb;
  let db: TestDb["client"];

  let member: TestUser;
  let outsider: TestUser;
  let org: TestOrg;
  let repo: TestRepo;
  let memberToken: string;
  let outsiderToken: string;

  beforeAll(async () => {
    testDb = await createTestDb();
    db = testDb.client;
    globalThis.__checkpointTestDb = db;
  }, 120_000);

  afterAll(async () => {
    await testDb.teardown();
    delete globalThis.__checkpointTestDb;
  });

  beforeEach(async () => {
    await testDb.reset();
    member = await makeUser(db);
    outsider = await makeUser(db);
    org = await makeOrg(db, {
      ownerId: member.id,
      ownerRole: "ADMIN",
      defaultRepoAccess: "READ",
    });
    repo = await makeRepo(db, org.id, member.id, { public: false });
    memberToken = (await makeApiToken(db, member.id)).token;
    outsiderToken = (await makeApiToken(db, outsider.id)).token;
  });

  async function post(
    body: Record<string, unknown>,
    token?: string,
  ): Promise<{ status: number; body: unknown }> {
    const { POST } = await import("~/app/api/ci/badges/route");
    const headers = new Headers({ "content-type": "application/json" });
    if (token) headers.set("authorization", `Bearer ${token}`);
    const request = new Request("http://localhost/api/ci/badges", {
      method: "POST",
      headers,
      body: JSON.stringify({
        changelist: 0,
        badges: [{ name: "Editor", state: "success" }],
        ...body,
      }),
    });
    const response = await POST(request as unknown as NextRequest);
    return { status: response.status, body: await response.json() };
  }

  it("unauthenticated callers get the same response for a real private repo and a nonexistent one", async () => {
    const real = await post({ repo: `${org.name}/${repo.name}` });
    const missing = await post({ repo: `${org.name}/no-such-repo` });
    const missingOrg = await post({ repo: "no-such-org/no-such-repo" });
    expect(real.status).toBe(401);
    expect(missing).toEqual(real);
    expect(missingOrg).toEqual(real);
  });

  it("an outsider gets the same response for an existing private repo and a nonexistent one", async () => {
    const byName = await post(
      { repo: `${org.name}/${repo.name}` },
      outsiderToken,
    );
    const byId = await post({ repoId: repo.id }, outsiderToken);
    const missingName = await post(
      { repo: `${org.name}/no-such-repo` },
      outsiderToken,
    );
    const missingId = await post({ repoId: "no-such-id" }, outsiderToken);
    expect(missingName.status).toBe(404);
    expect(byName).toEqual(missingName);
    expect(byId).toEqual(missingName);
    expect(missingId).toEqual(missingName);
    expect(await db.buildBadge.count()).toBe(0);
  });

  it("a deleted repo is not found, even for a member", async () => {
    await db.repo.update({
      where: { id: repo.id },
      data: { deletedAt: new Date() },
    });
    const missing = await post(
      { repo: `${org.name}/no-such-repo` },
      memberToken,
    );
    expect(missing.status).toBe(404);
    expect(await post({ repo: `${org.name}/${repo.name}` }, memberToken)).toEqual(
      missing,
    );
    expect(await post({ repoId: repo.id }, memberToken)).toEqual(missing);
  });

  it("a repo of a deleted org is not found", async () => {
    await db.org.update({
      where: { id: org.id },
      data: { deletedAt: new Date() },
    });
    const result = await post(
      { repo: `${org.name}/${repo.name}` },
      memberToken,
    );
    expect(result.status).toBe(404);
  });

  it("a live repo name resolves past a deleted repo with the same name", async () => {
    await db.repo.update({
      where: { id: repo.id },
      data: { deletedAt: new Date(), name: `${repo.name}-deleted` },
    });
    const fresh = await makeRepo(db, org.id, member.id, { name: repo.name });
    const result = await post(
      { repo: `${org.name}/${repo.name}` },
      memberToken,
    );
    expect(result).toEqual({ status: 200, body: { ok: true, count: 1 } });
    expect(
      await db.buildBadge.count({ where: { repoId: fresh.id } }),
    ).toBe(1);
  });

  it("a member posts badges by name and by id", async () => {
    expect(
      await post({ repo: `${org.name}/${repo.name}` }, memberToken),
    ).toEqual({ status: 200, body: { ok: true, count: 1 } });
    expect(await post({ repoId: repo.id }, memberToken)).toEqual({
      status: 200,
      body: { ok: true, count: 1 },
    });
  });
});
