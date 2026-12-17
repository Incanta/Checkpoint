/**
 * Which keys of a repo's R2 bucket clients may touch, and which are locked.
 *
 * Clients read and write only content blocks (`chunks/`) and version indexes
 * and block maps (`versions/`). Everything else under the repo's base path is
 * the server's: the dedup index (`index/`), state-tree blocks (`tree/`), and
 * leases. Credentials scoped to these prefixes cannot read or forge those.
 *
 * Every key under those two prefixes is written once and named after its
 * content, so they are also the prefixes a bucket lock protects: a client
 * holding write credentials can add objects there but never overwrite or
 * delete one.
 *
 * Keys carry the repo's base path without its leading slash, the way the
 * addon's S3 adapter and the server's backend build them.
 */
export function clientR2Prefixes(repo: {
  id: string;
  orgId: string;
}): string[] {
  const base = `${repo.orgId}/${repo.id}`;
  return [`${base}/chunks/`, `${base}/versions/`];
}

/** The prefixes a repo's bucket lock rules protect. */
export function lockedR2Prefixes(repo: { id: string; orgId: string }): string[] {
  return clientR2Prefixes(repo);
}

/**
 * The body of Cloudflare's "put bucket lock configuration" call: one rule per
 * prefix, locking its objects for as long as the rule exists. No prefixes
 * means no rules.
 */
export function r2LockConfiguration(prefixes: string[]) {
  return {
    rules: prefixes.map((prefix) => ({
      id: `checkpoint-${prefix.replace(/\/$/, "").split("/").pop()}`,
      enabled: true,
      prefix,
      condition: { type: "Indefinite" as const },
    })),
  };
}
