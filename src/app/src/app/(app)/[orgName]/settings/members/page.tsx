"use client";

import { useState } from "react";
import { useParams, notFound } from "next/navigation";
import { api } from "~/trpc/react";
import { useSession } from "~/lib/auth-client";
import { Button, Card, PageHeader, Badge, Avatar } from "~/app/_components/ui";
import { useDocumentTitle } from "~/app/_hooks/useDocumentTitle";
import { SettingsTabs } from "../_components/settings-tabs";

const MONTH_NAMES = [
  "",
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export default function OrgMembersPage() {
  const params = useParams<{ orgName: string }>();
  const orgName = decodeURIComponent(params.orgName);
  useDocumentTitle(`Members · ${orgName}`);
  const [newEmail, setNewEmail] = useState("");
  const [newRole, setNewRole] = useState<"MEMBER" | "ADMIN">("MEMBER");
  const utils = api.useUtils();

  const { data: org } = api.org.getOrg.useQuery({
    id: orgName,
    idIsName: true,
    includeUsers: true,
  });

  const { data: session } = useSession();
  const currentOrgUser = org?.users?.find(
    (u: { userId: string }) => u.userId === session?.user?.id,
  );
  if (org && currentOrgUser?.role !== "ADMIN") {
    notFound();
  }

  const { data: activityData } = api.org.getOrgActivity.useQuery(
    { orgId: org?.id ?? "" },
    { enabled: !!org?.id },
  );

  const { data: mfaReport } = api.org.getMfaReport.useQuery(
    { orgId: org?.id ?? "" },
    { enabled: !!org?.id },
  );
  const withoutMfa = new Set(
    mfaReport?.nonCompliant.map((entry) => entry.userId) ?? [],
  );

  const [lastInvite, setLastInvite] = useState<{
    email: string;
    signupUrl: string;
    emailSent: boolean;
  } | null>(null);
  const addUser = api.org.addUserToOrg.useMutation({
    onSuccess: (result, variables) => {
      setMemberError(null);
      setLastInvite({
        email: variables.userEmail,
        signupUrl: result.signupUrl,
        emailSent: result.emailSent,
      });
      setNewEmail("");
    },
  });
  const [memberError, setMemberError] = useState<string | null>(null);
  const setMemberRole = api.org.setMemberRole.useMutation({
    onSuccess: () => void utils.org.getOrg.invalidate(),
    onError: (err) => setMemberError(err.message),
  });
  const removeMember = api.org.removeMember.useMutation({
    onSuccess: () => void utils.org.getOrg.invalidate(),
    onError: (err) => setMemberError(err.message),
  });

  const members = org?.users ?? [];

  // Build a lookup from userId → activity for the current month
  const activityByUser = new Map<
    string,
    { writeCount: number; readCount: number }
  >();
  if (activityData) {
    for (const a of activityData.activities) {
      activityByUser.set(a.userId, {
        writeCount: a.writeCount,
        readCount: a.readCount,
      });
    }
  }

  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader
        title={`${orgName} members`}
        breadcrumbs={
          <span>
            <a
              href={`/${orgName}`}
              className="text-[var(--color-info)] hover:underline"
            >
              {orgName}
            </a>
            {" / Settings / Members"}
          </span>
        }
      />

      <SettingsTabs orgName={orgName} />

      <div className="space-y-6">
        {/* Monthly active users summary */}
        {activityData && (
          <Card>
            <h3 className="mb-3 text-sm font-semibold text-[var(--color-text-primary)]">
              Monthly active users, {MONTH_NAMES[activityData.summary.month]}{" "}
              {activityData.summary.year}
            </h3>
            <div className="flex gap-6 text-sm">
              <div>
                <span className="text-[var(--color-text-muted)]">
                  Write users (AWU):{" "}
                </span>
                <span className="font-medium text-[var(--color-text-primary)]">
                  {activityData.summary.totalActiveWriteUsers}
                </span>
              </div>
              <div>
                <span className="text-[var(--color-text-muted)]">
                  Read-only users (ARU):{" "}
                </span>
                <span className="font-medium text-[var(--color-text-primary)]">
                  {activityData.summary.totalActiveReadUsers}
                </span>
              </div>
              <div>
                <span className="text-[var(--color-text-muted)]">Total: </span>
                <span className="font-medium text-[var(--color-text-primary)]">
                  {activityData.summary.totalActiveUsers}
                </span>
              </div>
            </div>
          </Card>
        )}

        {/* Add member form */}
        <Card>
          <h3 className="mb-3 text-sm font-semibold text-[var(--color-text-primary)]">
            Invite a member
          </h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (newEmail.trim() && org) {
                addUser.mutate({
                  orgId: org.id,
                  userEmail: newEmail.trim(),
                  role: newRole,
                });
              }
            }}
            className="flex flex-wrap gap-2"
          >
            <input
              type="email"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="user@example.com"
              className="flex-1 rounded-md border border-[var(--color-border-default)] bg-[var(--color-bg-primary)] px-3 py-1.5 text-sm text-[var(--color-text-primary)] placeholder-[var(--color-text-muted)] outline-none focus:border-[var(--color-accent)]"
            />
            <select
              value={newRole}
              onChange={(e) => setNewRole(e.target.value as "MEMBER" | "ADMIN")}
              className="rounded-md border border-[var(--color-border-default)] bg-[var(--color-bg-primary)] px-3 py-1.5 text-sm text-[var(--color-text-primary)] outline-none"
            >
              <option value="MEMBER">Member</option>
              <option value="ADMIN">Admin</option>
            </select>
            <Button
              type="submit"
              size="sm"
              disabled={!newEmail.trim() || addUser.isPending}
            >
              {addUser.isPending ? "Inviting..." : "Invite"}
            </Button>
          </form>
          <p className="mt-2 text-xs text-[var(--color-text-muted)]">
            They join once they accept the invitation, signing up first if they
            have no account.
          </p>
          {lastInvite && (
            <div className="mt-3 rounded-md border border-[var(--color-border-default)] p-3 text-sm text-[var(--color-text-secondary)]">
              {lastInvite.emailSent
                ? `Invitation emailed to ${lastInvite.email}. You can also share this link:`
                : `Send this invitation link to ${lastInvite.email}:`}
              <input
                readOnly
                value={lastInvite.signupUrl}
                onFocus={(e) => e.currentTarget.select()}
                className="mt-2 w-full rounded-md border border-[var(--color-border-default)] bg-[var(--color-bg-primary)] px-2 py-1 font-mono text-xs text-[var(--color-text-primary)]"
              />
            </div>
          )}
          {addUser.error && (
            <p className="mt-2 text-sm text-[var(--color-danger)]">
              {addUser.error.message}
            </p>
          )}
        </Card>

        {/* Member list */}
        <Card padding={false}>
          <div className="divide-y divide-[var(--color-border-default)]">
            {memberError && (
              <p className="px-4 py-2 text-sm text-[var(--color-danger)]">
                {memberError}
              </p>
            )}
            {members.map((member) => {
              const activity = activityByUser.get(member.user.id);
              return (
                <div
                  key={member.user.id}
                  className="flex items-center justify-between px-4 py-3"
                >
                  <div className="flex items-center gap-3">
                    <Avatar
                      src={member.user.image}
                      name={member.user.name}
                      email={member.user.email}
                      size="sm"
                    />
                    <div>
                      <div className="text-sm font-medium text-[var(--color-text-primary)]">
                        {member.user.name ?? member.user.email}
                      </div>
                      {member.user.name && (
                        <div className="text-xs text-[var(--color-text-secondary)]">
                          {member.user.email}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {withoutMfa.has(member.user.id) && (
                      <Badge
                        variant={mfaReport?.requireMfa ? "danger" : "warning"}
                      >
                        {mfaReport?.requireMfa ? "Blocked: no MFA" : "No MFA"}
                      </Badge>
                    )}
                    {activity && activity.writeCount > 0 && (
                      <Badge variant="accent">AWU</Badge>
                    )}
                    {activity &&
                      activity.readCount > 0 &&
                      activity.writeCount === 0 && (
                        <Badge variant="info">ARU</Badge>
                      )}
                    {org && (
                      <select
                        aria-label={`Role of ${member.user.name ?? member.user.email}`}
                        value={member.role}
                        disabled={setMemberRole.isPending}
                        onChange={(e) => {
                          setMemberError(null);
                          setMemberRole.mutate({
                            orgId: org.id,
                            userId: member.user.id,
                            role: e.target.value as
                              | "ADMIN"
                              | "MEMBER"
                              | "BILLING",
                          });
                        }}
                        className="rounded-md border border-[var(--color-border-default)] bg-[var(--color-bg-primary)] px-2 py-1 text-xs text-[var(--color-text-primary)] outline-none"
                      >
                        <option value="MEMBER">Member</option>
                        <option value="ADMIN">Admin</option>
                        {member.role === "BILLING" && (
                          <option value="BILLING">Billing</option>
                        )}
                      </select>
                    )}
                    {org && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={removeMember.isPending}
                        onClick={() => {
                          const label = member.user.name ?? member.user.email;
                          if (
                            window.confirm(
                              `Remove ${label} from ${org.name}? They lose access to its repositories.`,
                            )
                          ) {
                            setMemberError(null);
                            removeMember.mutate({
                              orgId: org.id,
                              userId: member.user.id,
                            });
                          }
                        }}
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
            {members.length === 0 && (
              <p className="px-4 py-6 text-center text-sm text-[var(--color-text-muted)]">
                No members found.
              </p>
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}
