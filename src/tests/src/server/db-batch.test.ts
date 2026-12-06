/**
 * inBatches splits caller-sized `in: [...]` lists so no single statement goes
 * past Postgres's 32,767 bind-variable limit. The API suite runs on SQLite,
 * which never hits that limit, so these cases pin the slicing itself: nothing
 * dropped, nothing duplicated, order kept, and no batch over the cap.
 */
import { describe, expect, it } from "vitest";

import { IN_LIST_BATCH_SIZE, inBatches } from "~/server/db-batch";

const POSTGRES_MAX_BIND_VARIABLES = 32_767;

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("inBatches", () => {
  it("leaves headroom under the Postgres bind limit for a query's other parameters", () => {
    expect(IN_LIST_BATCH_SIZE).toBeLessThan(POSTGRES_MAX_BIND_VARIABLES - 100);
  });

  it("yields nothing for an empty list, so callers issue no query", () => {
    expect([...inBatches([])]).toEqual([]);
  });

  it("yields a single batch when the list fits", () => {
    expect([...inBatches([1, 2, 3], 5)]).toEqual([[1, 2, 3]]);
  });

  it("yields exactly one batch at the boundary, not a trailing empty one", () => {
    expect([...inBatches(range(4), 4)]).toEqual([[0, 1, 2, 3]]);
  });

  it("puts the remainder in a final short batch one past the boundary", () => {
    expect([...inBatches(range(5), 4)]).toEqual([[0, 1, 2, 3], [4]]);
  });

  it("splits a list past the bind limit (a full-tree submit) under the cap, losing nothing", () => {
    const ids = range(POSTGRES_MAX_BIND_VARIABLES + 2);
    const batches = [...inBatches(ids)];

    expect(batches.every((b) => b.length <= IN_LIST_BATCH_SIZE)).toBe(true);
    expect(batches.map((b) => b.length)).toEqual([
      IN_LIST_BATCH_SIZE,
      ids.length - IN_LIST_BATCH_SIZE,
    ]);
    expect(batches.flat()).toEqual(ids);
  });

  it("does not mutate the input", () => {
    const ids = range(10);
    [...inBatches(ids, 3)];
    expect(ids).toEqual(range(10));
  });
});
