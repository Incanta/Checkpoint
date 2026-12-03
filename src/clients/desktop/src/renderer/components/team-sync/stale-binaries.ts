import { atom, useAtomValue, useSetAtom } from "jotai";
import { useCallback } from "react";
// Types only: the common package's runtime is for Node, not the renderer.
import type { TeamSyncBinariesStatusEntry } from "@checkpointvcs/common";
import { currentWorkspaceAtom } from "../../../common/state/workspace";
import {
  teamSyncChangelistsAtom,
  teamSyncMetadataAtom,
  teamSyncSettingsAtom,
  getWsRecord,
  type TeamSyncChangelistMeta,
} from "../../../common/state/team-sync";
import { ipc } from "../../pages/ipc";

/** One artifact type whose binaries would not match the target's code. */
export interface StaleBinaries {
  type: string;
  entry: TeamSyncBinariesStatusEntry;
  /** Set for a linked repo's binaries (an engine's): the repo's name. */
  repo?: string;
}

const isStale = (entry: TeamSyncBinariesStatusEntry | undefined): boolean =>
  entry?.status === "outdated" || entry?.status === "none";

/** A sync waiting on the user to accept stale or missing binaries. */
export interface StaleSyncConfirm {
  changelistNumber: number | null;
  /** The changelist the sync lands on (the head, for a sync to latest). */
  displayChangelist: number;
  stale: StaleBinaries[];
}

// Renderer-only: the prompt belongs to this window, not the shared store.
export const staleSyncConfirmAtom = atom<StaleSyncConfirm | null>(null);

/**
 * The binaries a sync to this changelist would get outdated or not at all:
 * the workspace's own artifact types, and those of its linked repos (graded
 * at the pin this changelist sets; the server only grades the types the
 * linked workspaces take). Empty when nothing is taken, or the server did not
 * say (an older one).
 */
export function staleBinariesOf(
  meta: TeamSyncChangelistMeta | undefined,
  artifactTypes: string[],
): StaleBinaries[] {
  const own = artifactTypes
    .map((type) => ({ type, entry: meta?.binaries?.[type] }))
    .filter((s): s is StaleBinaries => isStale(s.entry));
  const linked = Object.entries(meta?.linkedBinaries ?? {}).flatMap(
    ([repo, types]) =>
      Object.entries(types)
        .filter(([, entry]) => isStale(entry))
        .map(([type, entry]) => ({ type, entry, repo })),
  );
  return [...own, ...linked];
}

/** How a stale type reads in the row tooltip and the prompt. */
export function describeStaleBinaries(stale: StaleBinaries): string {
  const what = stale.repo ? `${stale.repo} ${stale.type}` : stale.type;
  return stale.entry.status === "none" || stale.entry.changelistNumber === null
    ? `no ${what} binaries are available`
    : stale.repo
      ? `${what} binaries are from ${stale.repo} CL ${stale.entry.changelistNumber}, and its code changed since`
      : `${what} binaries are from CL ${stale.entry.changelistNumber}, and code changed since`;
}

/**
 * Team Sync's sync action: syncs straight away when the binaries would match,
 * or asks first (StaleBinariesDialog) when they would be outdated or missing.
 * Pass null for the latest changelist.
 */
export function useTeamSyncRequest(): (changelistNumber: number | null) => void {
  const workspace = useAtomValue(currentWorkspaceAtom);
  const changelistsRecord = useAtomValue(teamSyncChangelistsAtom);
  const metadataRecord = useAtomValue(teamSyncMetadataAtom);
  const settingsRecord = useAtomValue(teamSyncSettingsAtom);
  const setConfirm = useSetAtom(staleSyncConfirmAtom);

  return useCallback(
    (changelistNumber: number | null) => {
      const metadata = getWsRecord(metadataRecord, workspace?.id);
      const types = getWsRecord(settingsRecord, workspace?.id)?.artifactTypes ?? [];
      // A sync to latest lands on the newest changelist in the list.
      const target =
        changelistNumber ??
        getWsRecord(changelistsRecord, workspace?.id)?.entries[0]?.number ??
        null;
      const stale =
        target === null ? [] : staleBinariesOf(metadata?.[String(target)], types);
      if (target === null || stale.length === 0) {
        ipc.sendMessage("team-sync:sync", { changelistNumber });
        return;
      }
      setConfirm({ changelistNumber, displayChangelist: target, stale });
    },
    [workspace?.id, changelistsRecord, metadataRecord, settingsRecord, setConfirm],
  );
}
