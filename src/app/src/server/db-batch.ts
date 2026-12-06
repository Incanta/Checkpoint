/**
 * Postgres caps a prepared statement at 32,767 bind variables, and Prisma
 * binds each value of an `in: [...]` list separately. A query whose list is
 * sized by the caller (every file in a submit, every path in a merge) has to be
 * split, or a large enough change fails outright. SQLite builds tolerate far
 * more, so the failure only shows up on Postgres.
 *
 * 20,000 leaves headroom for the query's other parameters, and matches the
 * batch size the submit path already uses for its file lookups.
 */
export const IN_LIST_BATCH_SIZE = 20_000;

/** Yields consecutive slices of `items`, each at most `size` long. */
export function* inBatches<T>(
  items: readonly T[],
  size: number = IN_LIST_BATCH_SIZE,
): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) {
    yield items.slice(i, i + size);
  }
}
