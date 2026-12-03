import { useAtom, useAtomValue } from "jotai";
import { currentWorkspaceAtom } from "../../../../common/state/workspace";
import { ipc } from "../../../pages/ipc";
import { Button, Dialog } from "../../ui";
import { describeStaleBinaries, staleSyncConfirmAtom } from "../stale-binaries";

/**
 * Asks before a sync whose binaries would not match the target changelist's
 * code: its build has not finished or failed, and an older build would be
 * used, or there is none. The row is greyed out in the browser for the same
 * reason. Nothing has synced yet.
 */
export default function StaleBinariesDialog(): React.ReactElement | null {
  const currentWorkspace = useAtomValue(currentWorkspaceAtom);
  const [pending, setPending] = useAtom(staleSyncConfirmAtom);
  if (!pending) return null;

  const dismiss = (): void => setPending(null);
  const syncAnyway = (): void => {
    ipc.sendMessage("team-sync:sync", {
      changelistNumber: pending.changelistNumber,
    });
    setPending(null);
  };

  return (
    <Dialog
      header="Sync with outdated binaries?"
      visible
      onHide={dismiss}
      style={{ width: "34rem" }}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={dismiss}>
            Cancel
          </Button>
          <Button onClick={syncAnyway}>Sync anyway</Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3 text-sm text-[var(--color-text-secondary)]">
        <div>
          Changelist {pending.displayChangelist} has no finished build that
          matches its code yet, so syncing{" "}
          {currentWorkspace?.name ?? "this workspace"} to it gives you binaries
          that may not work with it:
        </div>
        <ul className="m-0 list-disc pl-5">
          {pending.stale.map((s) => (
            <li key={s.type}>{describeStaleBinaries(s)}.</li>
          ))}
        </ul>
        <div className="text-xs text-[var(--color-text-muted)]">
          Wait for the build, sync an earlier changelist, or sync anyway and
          build locally. Nothing has synced yet.
        </div>
      </div>
    </Dialog>
  );
}
