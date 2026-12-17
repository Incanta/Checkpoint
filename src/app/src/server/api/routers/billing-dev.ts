import { z } from "zod";
import { TRPCError } from "@trpc/server";
import type { PrismaClient } from "@prisma/client";

import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { Logger } from "~/server/logging";
import { assertDevModeAllowed } from "~/server/dev-mode";
import { TimeManager } from "~/server/time";
import {
  getSchedulerState,
  runBillingChecks,
} from "~/server/billing/scheduler";
import { reportOrgMeters } from "~/server/billing/meter-reporting";
import { calculateStorageCharge } from "~/server/billing/storage-usage";
import { checkTrialExpiry } from "~/server/billing/trial";
import { checkDelinquency } from "~/server/billing/delinquency";

// Every procedure first passes the dev-mode guard (server/dev-mode.ts), then
// an authorization check: procedures that act on one org need an ADMIN of
// that org or a checkpointAdmin; procedures that read or act on every org,
// or on process-wide state (scheduler, simulated time), need a
// checkpointAdmin.

async function isCheckpointAdmin(
  db: PrismaClient,
  userId: string,
): Promise<boolean> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { checkpointAdmin: true },
  });
  return user?.checkpointAdmin === true;
}

async function assertInstanceAdmin(
  db: PrismaClient,
  userId: string,
): Promise<void> {
  await assertDevModeAllowed();
  if (!(await isCheckpointAdmin(db, userId))) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only instance admins can use instance-wide dev billing tools",
    });
  }
}

async function assertOrgAdmin(
  db: PrismaClient,
  userId: string,
  orgId: string,
): Promise<void> {
  await assertDevModeAllowed();
  if (await isCheckpointAdmin(db, userId)) return;
  const orgUser = await db.orgUser.findUnique({
    where: { orgId_userId: { orgId, userId } },
    select: { role: true },
  });
  if (orgUser?.role !== "ADMIN") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only org admins can use dev billing tools on this org",
    });
  }
}

export const billingDevRouter = createTRPCRouter({
  /** Get current scheduler state. */
  getSchedulerState: protectedProcedure.query(async ({ ctx }) => {
    await assertInstanceAdmin(ctx.db, ctx.session.user.id);
    const state = getSchedulerState();
    return {
      lastDailyRun: state.lastDailyRun,
      isRunning: state.intervalId !== null,
    };
  }),

  /** Reset scheduler dedup state so ticks can re-run. */
  resetSchedulerState: protectedProcedure.mutation(async ({ ctx }) => {
    await assertInstanceAdmin(ctx.db, ctx.session.user.id);
    const state = getSchedulerState();
    state.lastDailyRun = null;
    Logger.info("[BillingDev] Scheduler state reset");
    return { success: true };
  }),

  /** Trigger meter reporting for a single org or all orgs. */
  triggerMeterReport: protectedProcedure
    .input(
      z
        .object({
          orgId: z.string().optional(),
        })
        .optional(),
    )
    .mutation(async ({ ctx, input }) => {
      if (input?.orgId) {
        await assertOrgAdmin(ctx.db, ctx.session.user.id, input.orgId);
        const org = await ctx.db.org.findUniqueOrThrow({
          where: { id: input.orgId },
          select: { id: true, name: true, stripeCustomerId: true },
        });
        if (!org.stripeCustomerId) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Org has no Stripe customer ID",
          });
        }

        const storage = await calculateStorageCharge(org.id, ctx.db);
        await reportOrgMeters(
          org.id,
          org.stripeCustomerId,
          storage.totalGB,
          storage.buckets,
          ctx.db,
        );

        Logger.info(`[BillingDev] Meter report triggered for org ${org.name}`);
        return { orgId: org.id, storageBuckets: storage.buckets };
      }

      // All orgs
      await assertInstanceAdmin(ctx.db, ctx.session.user.id);
      const orgs = await ctx.db.org.findMany({
        where: {
          subscriptionStatus: { in: ["ACTIVE", "TRIAL", "PAST_DUE"] },
          stripeCustomerId: { not: null },
          deletedAt: null,
        },
        select: { id: true, name: true, stripeCustomerId: true },
      });

      let success = 0;
      for (const org of orgs) {
        if (!org.stripeCustomerId) continue;
        try {
          const storage = await calculateStorageCharge(org.id, ctx.db);
          await reportOrgMeters(
            org.id,
            org.stripeCustomerId,
            storage.totalGB,
            storage.buckets,
            ctx.db,
          );
          success++;
        } catch {
          // continue with next org
        }
      }

      Logger.info(
        `[BillingDev] Meter report triggered for ${success}/${orgs.length} orgs`,
      );
      return { reported: success, total: orgs.length };
    }),

  /** Trigger all daily checks immediately. */
  triggerDailyChecks: protectedProcedure.mutation(async ({ ctx }) => {
    await assertInstanceAdmin(ctx.db, ctx.session.user.id);
    await runBillingChecks(TimeManager.date());
    Logger.info("[BillingDev] Daily checks triggered");
    return { success: true };
  }),

  /** Trigger trial expiry check. */
  triggerTrialExpiry: protectedProcedure.mutation(async ({ ctx }) => {
    await assertInstanceAdmin(ctx.db, ctx.session.user.id);
    await checkTrialExpiry(ctx.db);
    Logger.info("[BillingDev] Trial expiry check triggered");
    return { success: true };
  }),

  /** Trigger delinquency check. */
  triggerDelinquencyCheck: protectedProcedure.mutation(async ({ ctx }) => {
    await assertInstanceAdmin(ctx.db, ctx.session.user.id);
    await checkDelinquency(ctx.db);
    Logger.info("[BillingDev] Delinquency check triggered");
    return { success: true };
  }),

  /** Override date fields on an org to simulate time passing. */
  setOrgDates: protectedProcedure
    .input(
      z.object({
        orgId: z.string(),
        trialEndsAt: z.string().datetime().nullable().optional(),
        delinquentSince: z.string().datetime().nullable().optional(),
        suspendedAt: z.string().datetime().nullable().optional(),
        canceledAt: z.string().datetime().nullable().optional(),
        subscriptionStatus: z
          .enum(["ACTIVE", "TRIAL", "PAST_DUE", "SUSPENDED", "CANCELED"])
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertOrgAdmin(ctx.db, ctx.session.user.id, input.orgId);

      const data: Record<string, unknown> = {};
      if (input.trialEndsAt !== undefined) {
        data.trialEndsAt = input.trialEndsAt
          ? new Date(input.trialEndsAt)
          : null;
      }
      if (input.delinquentSince !== undefined) {
        data.delinquentSince = input.delinquentSince
          ? new Date(input.delinquentSince)
          : null;
      }
      if (input.suspendedAt !== undefined) {
        data.suspendedAt = input.suspendedAt
          ? new Date(input.suspendedAt)
          : null;
      }
      if (input.canceledAt !== undefined) {
        data.canceledAt = input.canceledAt ? new Date(input.canceledAt) : null;
      }
      if (input.subscriptionStatus !== undefined) {
        data.subscriptionStatus = input.subscriptionStatus;
      }

      const org = await ctx.db.org.update({
        where: { id: input.orgId },
        data,
        select: {
          id: true,
          name: true,
          subscriptionStatus: true,
          trialEndsAt: true,
          delinquentSince: true,
          suspendedAt: true,
          canceledAt: true,
        },
      });

      Logger.info(`[BillingDev] Updated org dates: ${JSON.stringify(org)}`);
      return org;
    }),

  /** Override invoice status for testing. */
  setInvoiceStatus: protectedProcedure
    .input(
      z.object({
        invoiceId: z.string(),
        status: z.enum(["DRAFT", "ISSUED", "PAID", "FAILED", "HELD"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertDevModeAllowed();
      const target = await ctx.db.invoice.findUnique({
        where: { id: input.invoiceId },
        select: { orgId: true },
      });
      if (!target) throw new TRPCError({ code: "NOT_FOUND" });
      await assertOrgAdmin(ctx.db, ctx.session.user.id, target.orgId);

      const data: Record<string, unknown> = { status: input.status };
      if (input.status === "PAID") data.paidAt = TimeManager.date();
      if (input.status === "FAILED") data.failedAt = TimeManager.date();
      if (input.status === "ISSUED") data.issuedAt = TimeManager.date();
      if (input.status === "HELD") data.heldAt = TimeManager.date();

      const invoice = await ctx.db.invoice.update({
        where: { id: input.invoiceId },
        data,
        select: {
          id: true,
          orgId: true,
          year: true,
          month: true,
          status: true,
          totalCents: true,
        },
      });

      Logger.info(
        `[BillingDev] Invoice ${invoice.id} status set to ${input.status}`,
      );
      return invoice;
    }),

  /** List all orgs with billing info for dev tools. */
  listOrgs: protectedProcedure.query(async ({ ctx }) => {
    await assertInstanceAdmin(ctx.db, ctx.session.user.id);
    return ctx.db.org.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        name: true,
        subscriptionStatus: true,
        subscriptionTier: true,
        stripeCustomerId: true,
        stripeSubscriptionId: true,
        trialEndsAt: true,
        delinquentSince: true,
        suspendedAt: true,
        canceledAt: true,
        creditBalanceCents: true,
      },
      orderBy: { name: "asc" },
    });
  }),

  /** List invoices for an org. */
  listInvoices: protectedProcedure
    .input(z.object({ orgId: z.string() }))
    .query(async ({ ctx, input }) => {
      await assertOrgAdmin(ctx.db, ctx.session.user.id, input.orgId);
      return ctx.db.invoice.findMany({
        where: { orgId: input.orgId },
        orderBy: [{ year: "desc" }, { month: "desc" }],
        include: { items: true },
      });
    }),

  /** Set a simulated day for billing/metering systems. */
  setSimulatedDay: protectedProcedure
    .input(
      z.object({
        year: z.number().int().min(2020).max(2100),
        month: z.number().int().min(1).max(12),
        day: z.number().int().min(1).max(31),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertInstanceAdmin(ctx.db, ctx.session.user.id);
      TimeManager.setDay(input.year, input.month, input.day);
      Logger.info(
        `[BillingDev] Simulated day set to ${input.year}-${String(input.month).padStart(2, "0")}-${String(input.day).padStart(2, "0")}`,
      );
      return {
        simulatedDate: TimeManager.date().toISOString(),
        isSimulated: true,
      };
    }),

  /** Clear time simulation, revert to real time. */
  clearSimulatedDay: protectedProcedure.mutation(async ({ ctx }) => {
    await assertInstanceAdmin(ctx.db, ctx.session.user.id);
    TimeManager.clearSimulation();
    Logger.info("[BillingDev] Time simulation cleared");
    return { simulatedDate: null, isSimulated: false };
  }),

  /** Get current time info (real and simulated). */
  getTimeInfo: protectedProcedure.query(async ({ ctx }) => {
    await assertInstanceAdmin(ctx.db, ctx.session.user.id);
    return {
      realTime: new Date().toISOString(),
      effectiveTime: TimeManager.date().toISOString(),
      isSimulated: TimeManager.isSimulated(),
    };
  }),
});
