import React, { useEffect, useState } from "react";
import { useAtomValue } from "jotai";
import { workspaceSyncStatusAtom } from "../../common/state/workspace";
import { ipc } from "../pages/ipc";

/**
 * Shown when the branch this workspace syncs was merged or deleted on the
 * server (usually by a teammate). Pulls fail until the workspace moves off
 * it, so the banner says why and offers the switch the daemon recommends.
 */
export default function MissingBranchBanner(): React.ReactElement | null {
  const syncStatus = useAtomValue(workspaceSyncStatusAtom);
  const missing = syncStatus?.missingBranch;
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const offSuccess = ipc.on("workspace:select-branch:success", () => {
      setSwitching(false);
      setError(null);
    });
    const offError = ipc.on("workspace:select-branch:error", (data) => {
      setSwitching(false);
      setError(data.message);
    });
    return () => {
      offSuccess();
      offError();
    };
  }, []);

  if (!missing) return null;

  const handleSwitch = (): void => {
    setSwitching(true);
    setError(null);
    ipc.sendMessage("workspace:select-branch", { name: missing.switchTo });
  };

  const title =
    missing.reason === "merged"
      ? `Branch "${missing.name}" was merged`
      : missing.reason === "deleted"
        ? `Branch "${missing.name}" was deleted`
        : `Branch "${missing.name}" no longer exists`;

  return (
    <div
      role="alert"
      className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2"
      style={{
        backgroundColor:
          "color-mix(in srgb, var(--color-warning) 15%, var(--color-bg-secondary))",
        borderColor:
          "color-mix(in srgb, var(--color-warning) 30%, var(--color-bg-secondary))",
      }}
    >
      <div className="min-w-0 flex-1">
        <p className="m-0 text-sm font-semibold text-[var(--color-warning)]">
          {title}
        </p>
        <p className="mt-0.5 mb-0 text-xs text-[var(--color-text-secondary)]">
          {missing.message}
        </p>
        {error && (
          <p className="mt-0.5 mb-0 text-xs text-[var(--color-danger)]">
            {error}
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={handleSwitch}
        disabled={switching}
        className="shrink-0 rounded border px-2 py-1 text-xs text-[var(--color-warning)] hover:bg-[var(--color-warning)]/10 disabled:opacity-50"
        style={{
          borderColor:
            "color-mix(in srgb, var(--color-warning) 40%, var(--color-bg-secondary))",
        }}
      >
        {switching ? "Switching..." : `Switch to ${missing.switchTo}`}
      </button>
    </div>
  );
}
