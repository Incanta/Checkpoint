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
}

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
 * The workspace's artifact types whose binaries a sync to this changelist
 * would get outdated or not at all. Empty when the workspace takes no
 * binaries, or the server did not say (an older one).
 */
export function staleBinariesOf(
  meta: TeamSyncChangelistMeta | undefined,
  artifactTypes: string[],
): StaleBinaries[] {
  if (!meta?.binaries) return [];
  return artifactTypes
    .map((type) => ({ type, entry: meta.binaries![type] }))
    .filter(
      (s): s is StaleBinaries =>
        s.entry?.status === "outdated" || s.entry?.status === "none",
    );
}

/** How a stale type reads in the row tooltip and the prompt. */
export function describeStaleBinaries(stale: StaleBinaries): string {
  return stale.entry.status === "none" || stale.entry.changelistNumber === null
    ? `no ${stale.type} binaries are available`
    : `${stale.type} binaries are from CL ${stale.entry.changelistNumber}, and code changed since`;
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
