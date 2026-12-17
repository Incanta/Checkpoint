"use client";

import { useState } from "react";
import { notFound } from "next/navigation";
import { api, type RouterOutputs } from "~/trpc/react";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  PageHeader,
} from "~/app/_components/ui";
import { useDocumentTitle } from "~/app/_hooks/useDocumentTitle";
import { AdminTabs } from "../_components/admin-tabs";

/**
 * Review queue for deleted repos.
 *
 * Deleting a repo only hides it: its stored content stays until an admin
 * purges it here, which the server allows once the retention period has
 * passed. Until then a deleted repo can be restored under its old name.
 */

type DeletedRepo =
  RouterOutputs["admin"]["listDeletedRepos"]["repos"][number];

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(d: Date): string {
  return new Date(d).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export default function AdminDeletedReposPage(): React.ReactElement {
  useDocumentTitle("Deleted repos");

  const [error, setError] = useState<string | null>(null);
  const [purging, setPurging] = useState<DeletedRepo | null>(null);

  const { data: user, isLoading: userLoading } = api.user.me.useQuery();
  const list = api.admin.listDeletedRepos.useQuery(undefined, {
    enabled: !!user?.checkpointAdmin,
  });

  const utils = api.useUtils();
  const restore = api.admin.restoreDeletedRepo.useMutation({
    onSuccess: () => {
      setError(null);
      void list.refetch();
      // The sidebar lists repos of the admin's own orgs.
      void utils.org.myOrgs.invalidate();
    },
    onError: (err) => setError(err.message),
  });

  if (!userLoading && !user?.checkpointAdmin) {
    notFound();
  }

  const header = (
    <>
      <PageHeader
        title="Deleted repos"
        description={
          list.data
            ? `Deleted repos keep their stored content until you purge it. Purging is allowed ${list.data.retentionDays} days after deletion and cannot be undone.`
            : "Deleted repos keep their stored content until you purge it."
        }
      />
      <AdminTabs />
    </>
  );

  if (list.isLoading || !list.data) {
    return (
      <div>
        {header}
        <Card>
          <p className="text-sm text-[var(--color-text-secondary)]">Loading…</p>
        </Card>
      </div>
    );
  }

  const repos = list.data.repos;

  return (
    <div>
      {header}

      {error && (
        <Card className="mb-4 border-[var(--color-danger)]">
          <p className="text-sm text-[var(--color-danger)]">{error}</p>
        </Card>
      )}

      {repos.length === 0 ? (
        <EmptyState title="No deleted repos" />
      ) : (
        <Card className="p-0">
          <ul className="divide-y divide-[var(--color-border-muted)]">
            {repos.map((repo) => (
              <li
                key={repo.id}
                className="flex items-center justify-between gap-4 px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-[var(--color-text-primary)]">
                      {repo.orgName}/{repo.name}
                    </span>
                    {repo.storagePurgedAt ? (
                      <Badge variant="danger">Purged</Badge>
                    ) : repo.purgeable ? (
                      <Badge variant="warning">Purgeable</Badge>
                    ) : (
                      <Badge variant="info">Retained</Badge>
                    )}
                    {repo.orgDeleted && <Badge>Org deleted</Badge>}
                  </div>
                  <p className="mt-1 text-xs text-[var(--color-text-muted)]">
                    Deleted {formatDate(repo.deletedAt)}
                    {repo.deletedBy ? ` by ${repo.deletedBy}` : ""} ·{" "}
                    {formatSize(repo.storageBytes)} ·{" "}
                    {repo.storage === "r2" ? "R2 bucket" : "Server storage"}
                    {repo.storagePurgedAt
                      ? ` · Purged ${formatDate(repo.storagePurgedAt)}${repo.storagePurgedBy ? ` by ${repo.storagePurgedBy}` : ""}`
                      : repo.purgeable
                        ? ""
                        : ` · Purgeable from ${formatDate(repo.purgeEligibleAt)}`}
                  </p>
                </div>

                {!repo.storagePurgedAt && (
                  <div className="flex shrink-0 gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={restore.isPending}
                      onClick={() => restore.mutate({ repoId: repo.id })}
                    >
                      Restore
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={!repo.purgeable}
                      title={
                        repo.purgeable
                          ? undefined
                          : `Purging is allowed from ${formatDate(repo.purgeEligibleAt)}`
                      }
                      onClick={() => {
                        setError(null);
                        setPurging(repo);
                      }}
                    >
                      Purge content
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {purging && (
        <PurgeModal
          repo={purging}
          onClose={() => setPurging(null)}
          onDone={() => {
            setPurging(null);
            void list.refetch();
          }}
        />
      )}
    </div>
  );
}

function PurgeModal({
  repo,
  onClose,
  onDone,
}: {
  repo: DeletedRepo;
  onClose: () => void;
  onDone: () => void;
}): React.ReactElement {
  const [confirmName, setConfirmName] = useState("");
  const purge = api.admin.purgeDeletedRepoStorage.useMutation({
    onSuccess: onDone,
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-lg border border-[var(--color-border-default)] bg-[var(--color-bg-secondary)] p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-3 text-lg font-semibold text-[var(--color-text-primary)]">
          Purge {repo.orgName}/{repo.name}
        </h3>
        <p className="mb-3 text-sm text-[var(--color-text-secondary)]">
          This permanently deletes the repo&apos;s stored file content (
          {formatSize(repo.storageBytes)}). The repo can never be restored
          afterwards. Its history records stay in the database.
        </p>
        {repo.storage === "r2" && (
          <p className="mb-3 text-sm text-[var(--color-text-secondary)]">
            Cloudflare only deletes empty buckets. If the bucket still holds
            files, empty it first (for example with a lifecycle rule in the
            Cloudflare dashboard), then purge again.
          </p>
        )}
        <p className="mb-2 text-sm text-[var(--color-text-secondary)]">
          To confirm, type{" "}
          <strong className="text-[var(--color-text-primary)]">
            {repo.name}
          </strong>
        </p>
        <input
          type="text"
          value={confirmName}
          autoFocus
          onChange={(e) => setConfirmName(e.target.value)}
          placeholder={repo.name}
          className="mb-3 w-full rounded-md border border-[var(--color-danger)]/50 bg-[var(--color-bg-primary)] px-3 py-2 text-sm text-[var(--color-text-primary)] outline-none focus:border-[var(--color-danger)]"
        />
        {purge.error && (
          <p className="mb-3 text-sm text-[var(--color-danger)]">
            {purge.error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="danger"
            size="sm"
            disabled={confirmName !== repo.name || purge.isPending}
            onClick={() => purge.mutate({ repoId: repo.id, confirmName })}
          >
            {purge.isPending ? "Purging..." : "Purge content"}
          </Button>
        </div>
      </div>
    </div>
  );
}
