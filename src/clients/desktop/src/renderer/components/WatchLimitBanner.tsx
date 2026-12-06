import React, { useState } from "react";
import { useAtomValue } from "jotai";
import { workspaceSyncStatusAtom } from "../../common/state/workspace";

/**
 * Shown on Linux when the daemon cannot watch this workspace because the
 * inotify watch limit is too low for its folder tree. Nothing is missed (the
 * daemon rescans instead), but refreshes get slow, and only the user can raise
 * the limit, so the banner gives the commands. It goes away on its own once
 * the daemon's next retry succeeds.
 */
export default function WatchLimitBanner(): React.ReactElement | null {
  const syncStatus = useAtomValue(workspaceSyncStatusAtom);
  const issue = syncStatus?.watcherIssue;
  const [copied, setCopied] = useState(false);

  if (!issue) return null;

  const commands = issue.fix.join("\n");
  const handleCopy = (): void => {
    void navigator.clipboard.writeText(commands).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div
      role="alert"
      className="flex shrink-0 items-start justify-between gap-3 border-b px-4 py-2"
      style={{
        backgroundColor:
          "color-mix(in srgb, var(--color-warning) 15%, var(--color-bg-secondary))",
        borderColor:
          "color-mix(in srgb, var(--color-warning) 30%, var(--color-bg-secondary))",
      }}
    >
      <div className="min-w-0 flex-1">
        <p className="m-0 text-sm font-semibold text-[var(--color-warning)]">
          Not watching this workspace for changes
        </p>
        <p className="mt-0.5 mb-0 text-xs text-[var(--color-text-secondary)]">
          {issue.message}
        </p>
        <pre className="mt-1 mb-0 overflow-x-auto rounded bg-[var(--color-bg-primary)] px-2 py-1 text-xs text-[var(--color-text-primary)] select-text">
          {commands}
        </pre>
      </div>
      <button
        type="button"
        onClick={handleCopy}
        className="shrink-0 rounded border px-2 py-1 text-xs text-[var(--color-warning)] hover:bg-[var(--color-warning)]/10"
        style={{
          borderColor:
            "color-mix(in srgb, var(--color-warning) 40%, var(--color-bg-secondary))",
        }}
      >
        {copied ? "Copied" : "Copy commands"}
      </button>
    </div>
  );
}
