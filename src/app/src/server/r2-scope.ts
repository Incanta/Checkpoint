/**
 * The key prefixes a client's R2 credentials cover within a repo's bucket.
 *
 * Clients read and write only content blocks (`chunks/`) and version indexes
 * and block maps (`versions/`). Everything else under the repo's base path is
 * the server's: the dedup index (`index/`), state-tree blocks (`tree/`), and
 * leases. Credentials scoped to these prefixes cannot read or forge those.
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
