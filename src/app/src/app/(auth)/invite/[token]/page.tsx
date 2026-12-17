"use client";

import { use, useState } from "react";
import Link from "next/link";
import { useSession } from "~/lib/auth-client";
import { useDocumentTitle } from "~/app/_hooks/useDocumentTitle";
import { api } from "~/trpc/react";

const primaryButtonClassName =
  "flex w-full justify-center rounded-md bg-[var(--color-accent)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--color-accent-hover)] focus:ring-2 focus:ring-[var(--color-accent)] focus:ring-offset-2 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Where an invite link lands for someone who may already have an account.
 * Signed in, they accept it here; signed out, they go to sign in (or sign up)
 * with the invite, and come back here afterwards.
 */
export default function AcceptInvitePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  useDocumentTitle("Invitation · Checkpoint VCS");
  const { token } = use(params);
  const { data: session, isPending: sessionLoading } = useSession();
  const { data: invite, isLoading: inviteLoading } =
    api.invite.getByToken.useQuery({ token });
  const [error, setError] = useState<string | null>(null);

  const accept = api.invite.accept.useMutation({
    onSuccess: () => {
      const firstOrg = invite?.valid ? invite.orgNames[0] : undefined;
      window.location.href = firstOrg ? `/${encodeURIComponent(firstOrg)}` : "/";
    },
    onError: (err) => setError(err.message),
  });

  const signinHref = `/signin?invite=${encodeURIComponent(token)}`;
  const targets = invite?.valid
    ? [...invite.orgNames, ...invite.repoNames]
    : [];

  return (
    <div className="w-full max-w-md space-y-6 rounded-lg border border-[var(--color-border-default)] bg-[var(--color-bg-secondary)] p-8">
      <h2 className="text-center text-2xl font-semibold text-[var(--color-text-primary)]">
        Invitation
      </h2>

      {(sessionLoading || inviteLoading) && (
        <p className="text-center text-sm text-[var(--color-text-secondary)]">
          Loading…
        </p>
      )}

      {invite && !invite.valid && (
        <p className="text-sm text-[var(--color-danger)]">
          This invitation is no longer valid. It may have expired, been
          revoked, or already been used.
        </p>
      )}

      {invite?.valid && (
        <>
          <p className="text-sm text-[var(--color-text-primary)]">
            You&apos;ve been invited
            {targets.length > 0 ? (
              <>
                {" "}
                to <strong>{targets.join(", ")}</strong>
              </>
            ) : (
              " to Checkpoint"
            )}
            . The invitation is for <strong>{invite.email}</strong>.
          </p>

          {!sessionLoading && !session && (
            <Link href={signinHref} className={primaryButtonClassName}>
              Sign in or create an account
            </Link>
          )}

          {session && (
            <>
              <p className="text-sm text-[var(--color-text-secondary)]">
                You&apos;re signed in as {session.user.email}.
              </p>
              <button
                type="button"
                className={primaryButtonClassName}
                disabled={accept.isPending}
                onClick={() => {
                  setError(null);
                  accept.mutate({ token });
                }}
              >
                Accept invitation
              </button>
            </>
          )}
        </>
      )}

      {error && <p className="text-sm text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}
