import { Badge } from "~/app/_components/ui";

export const ISSUE_REPORT_URL = "https://github.com/incanta/checkpoint/issues/new";

// Shown wherever a repository uses an external issues platform (Jira, Codecks,
// HacknPlan). These integrations are experimental until they've been verified
// against more real accounts.
export function ExperimentalIssuesNotice({
  platformLabel,
  className = "",
}: {
  platformLabel: string;
  className?: string;
}) {
  return (
    <div
      role="note"
      className={`flex items-start gap-2 rounded-md border border-[var(--color-warning)]/40 bg-[var(--color-warning)]/10 px-3 py-2 text-xs text-[var(--color-text-secondary)] ${className}`}
    >
      <Badge variant="warning" className="shrink-0">
        Experimental
      </Badge>
      <p className="m-0">
        The {platformLabel} integration is experimental and may have issues. If
        something isn&apos;t working as expected, please{" "}
        <a
          href={ISSUE_REPORT_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[var(--color-info)] hover:underline"
        >
          open an issue on GitHub
        </a>
        .
      </p>
    </div>
  );
}
