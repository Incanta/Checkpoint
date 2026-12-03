import { useEffect, useState } from "react";
import { useAtomValue } from "jotai";
import type { TeamSyncArtifactChannel } from "@checkpointvcs/common";
import { currentWorkspaceAtom } from "../../../../common/state/workspace";
import {
  teamSyncLinkedArtifactsAtom,
  getWsRecord,
} from "../../../../common/state/team-sync";
import { ipc } from "../../../pages/ipc";
import { Button, Dialog } from "../../ui";
import { CheckRow } from "./shared";

export interface SyncArtifactsDialogProps {
  visible: boolean;
  onHide: () => void;
  /** The artifact channels in the repo config. */
  channels: TeamSyncArtifactChannel[];
  /** The types this workspace syncs now. */
  selected: string[];
}

interface Row {
  type: string;
  label: string;
  hint?: string;
}

/** The checkbox rows for a repo's channels, keeping chosen types it lost. */
function rowsFor(
  channels: TeamSyncArtifactChannel[],
  selected: string[],
): Row[] {
  const known = new Set(channels.map((c) => c.type));
  return [
    ...channels.map((c) => ({
      type: c.type,
      label: c.name ? `${c.name} (${c.type})` : c.type,
      ...(c.requiredBadges.length > 0 && {
        hint: `Only from changelists where ${c.requiredBadges.join(", ")} passed`,
      }),
    })),
    ...selected
      .filter((type) => !known.has(type))
      .map((type) => ({
        type,
        label: type,
        hint: "Not in the repo's teamsync.yaml any more",
      })),
  ];
}

const toggled = (list: string[], type: string): string[] =>
  list.includes(type) ? list.filter((t) => t !== type) : [...list, type];

/**
 * Picks which artifact types (build outputs uploaded for changelists) this
 * workspace applies on sync, and which its linked repos' workspaces do (an
 * engine's binaries, saved on the engine's workspace). None by default. Saves
 * on its own, apart from the settings dialog's Save.
 */
export default function SyncArtifactsDialog({
  visible,
  onHide,
  channels,
  selected,
}: SyncArtifactsDialogProps): React.ReactElement {
  const currentWorkspace = useAtomValue(currentWorkspaceAtom);
  const linkedRecord = useAtomValue(teamSyncLinkedArtifactsAtom);
  const linked = getWsRecord(linkedRecord, currentWorkspace?.id) ?? [];

  const [pending, setPending] = useState<string[]>([]);
  // Linked workspace id -> its pending types.
  const [linkedPending, setLinkedPending] = useState<Record<string, string[]>>(
    {},
  );

  useEffect(() => {
    if (visible) {
      setPending(selected);
      ipc.sendMessage("team-sync:linked-artifacts:get", null);
    }
  }, [visible, selected]);

  useEffect(() => {
    if (visible) {
      setLinkedPending(
        Object.fromEntries(linked.map((l) => [l.workspaceId, l.selected])),
      );
    }
    // Reset from the loaded state when it arrives or the dialog opens.
  }, [visible, linkedRecord]);

  const rows = rowsFor(channels, selected);

  const handleSave = (): void => {
    ipc.sendMessage("team-sync:update-settings", {
      settings: { artifactTypes: pending },
    });
    for (const link of linked) {
      const next = linkedPending[link.workspaceId] ?? link.selected;
      const same =
        next.length === link.selected.length &&
        next.every((t) => link.selected.includes(t));
      if (!same) {
        ipc.sendMessage("team-sync:linked-artifacts:set", {
          workspaceId: link.workspaceId,
          artifactTypes: next,
        });
      }
    }
    onHide();
  };

  return (
    <Dialog
      header="Sync Artifacts"
      visible={visible}
      onHide={onHide}
      dismissableMask
      style={{ width: "32rem" }}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onHide}>
            Cancel
          </Button>
          <Button onClick={handleSave}>Save</Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="m-0 text-sm text-[var(--color-text-secondary)]">
          Each sync applies the newest upload of the types you choose, at or
          before the changelist you sync to. Clearing a type removes its files
          on the next sync.
        </p>
        {rows.length === 0 ? (
          <div className="text-sm text-[var(--color-text-muted)]">
            This repo's teamsync.yaml defines no artifact types.
          </div>
        ) : (
          rows.map((row) => (
            <CheckRow
              key={row.type}
              checked={pending.includes(row.type)}
              onChange={() => setPending((prev) => toggled(prev, row.type))}
              label={row.label}
              hint={row.hint}
            />
          ))
        )}

        {linked
          .filter(
            (link) => link.channels.length > 0 || link.selected.length > 0,
          )
          .map((link) => {
            const chosen = linkedPending[link.workspaceId] ?? link.selected;
            return (
              <div
                key={link.workspaceId}
                className="flex flex-col gap-2 border-t border-[var(--color-border-muted)] pt-3"
              >
                <div className="text-sm font-medium text-[var(--color-text-primary)]">
                  {link.repo}{" "}
                  <span className="font-normal text-[var(--color-text-muted)]">
                    (linked repo, in {link.workspaceName})
                  </span>
                </div>
                {rowsFor(link.channels, link.selected).map((row) => (
                  <CheckRow
                    key={row.type}
                    checked={chosen.includes(row.type)}
                    onChange={() =>
                      setLinkedPending((prev) => ({
                        ...prev,
                        [link.workspaceId]: toggled(chosen, row.type),
                      }))
                    }
                    label={row.label}
                    hint={row.hint}
                  />
                ))}
              </div>
            );
          })}
      </div>
    </Dialog>
  );
}
