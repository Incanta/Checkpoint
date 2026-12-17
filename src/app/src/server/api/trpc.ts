/**
 * YOU PROBABLY DON'T NEED TO EDIT THIS FILE, UNLESS:
 * 1. You want to modify request context (see Part 1).
 * 2. You want to create a new middleware or type of procedure (see Part 3).
 *
 * TL;DR - This is where all the tRPC server stuff is created and plugged in. The pieces you will
 * need to use are documented accordingly near the end.
 */

import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { ZodError } from "zod";

import { auth } from "~/server/auth/config";
import { db } from "~/server/db";
import type { Session } from "~/server/auth/config";
import { Logger } from "../logging";
import { isLicenseManager } from "~/server/license-utils";

/**
 * 1. CONTEXT
 *
 * This section defines the "contexts" that are available in the backend API.
 *
 * These allow you to access things when processing a request, like the database, the session, etc.
 *
 * This helper generates the "internals" for a tRPC context. The API handler and RSC clients each
 * wrap this and provides the required context.
 *
 * @see https://trpc.io/docs/server/context
 */
export const createTRPCContext = async (opts: { headers: Headers }) => {
  let session: Session | null = null;

  const authorization = opts.headers.get("authorization");
  if (authorization?.startsWith("Bearer ")) {
    const apiToken = authorization.replace("Bearer ", "");
    const apiTokenData = await db.apiToken.findUnique({
      where: {
        token: apiToken,
        OR: [
          {
            expiresAt: null,
          },
          {
            // Strictly after now: revokeDevice sets expiresAt = now, so an
            // equal timestamp must already count as expired.
            expiresAt: {
              gt: new Date(),
            },
          },
        ],
      },
      include: {
        user: true,
      },
    });

    if (apiTokenData) {
      // TODO MIKE HERE: not sure about the default expires here?
      session = {
        user: apiTokenData.user,
        expires:
          apiTokenData.expiresAt?.toISOString() ??
          new Date(Date.now() + 3600 * 24 * 7 * 1000).toISOString(),
      };
    }
  } else {
    const authInstance = await auth;
    const betterAuthSession = await authInstance.api.getSession({
      headers: opts.headers,
    });

    if (betterAuthSession) {
      session = {
        user: {
          id: betterAuthSession.user.id,
          name: betterAuthSession.user.name,
          email: betterAuthSession.user.email,
          image: betterAuthSession.user.image,
        },
        expires: betterAuthSession.session.expiresAt.toISOString(),
      };
    }
  }

  return {
    db,
    session,
    ...opts,
  };
};

/**
 * 2. INITIALIZATION
 *
 * This is where the tRPC API is initialized, connecting the context and transformer. We also parse
 * ZodErrors so that you get typesafety on the frontend if your procedure fails due to validation
 * errors on the backend.
 */
const t = initTRPC.context<typeof createTRPCContext>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      data: {
        ...shape.data,
        zodError:
          error.cause instanceof ZodError ? error.cause.flatten() : null,
      },
    };
  },
});

/**
 * Create a server-side caller.
 *
 * @see https://trpc.io/docs/server/server-side-calls
 */
export const createCallerFactory = t.createCallerFactory;

/**
 * 3. ROUTER & PROCEDURE (THE IMPORTANT BIT)
 *
 * These are the pieces you use to build your tRPC API. You should import these a lot in the
 * "/src/server/api/routers" directory.
 */

/**
 * This is how you create new routers and sub-routers in your tRPC API.
 *
 * @see https://trpc.io/docs/router
 */
export const createTRPCRouter = t.router;

/**
 * Middleware for timing procedure execution, with an optional artificial delay in development.
 *
 * The delay simulates network latency so unwanted waterfalls show up locally. It is opt-in
 * (CHECKPOINT_DEV_LATENCY=1) because every procedure call pays it: one daemon submit or pull makes
 * a dozen or more calls, which cost the test suites (in-process and against `next dev`) most of
 * their run time and made everyday local use sluggish.
 */
const devLatency = process.env.CHECKPOINT_DEV_LATENCY === "1";

const timingMiddleware = t.middleware(async ({ next, path }) => {
  const start = Date.now();

  if (t._config.isDev && devLatency) {
    // artificial delay in dev
    const waitMs = Math.floor(Math.random() * 400) + 100;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const result = await next();

  const end = Date.now();
  Logger.trace(`[TRPC] ${path} took ${end - start}ms to execute`);

  return result;
});

/**
 * Public (unauthenticated) procedure
 *
 * This is the base piece you use to build new queries and mutations on your tRPC API. It does not
 * guarantee that a user querying is authorized, but you can still access user session data if they
 * are logged in.
 */
export const publicProcedure = t.procedure.use(timingMiddleware);

/**
 * Protected (authenticated) procedure
 *
 * If you want a query or mutation to ONLY be accessible to logged in users, use this. It verifies
 * the session is valid and guarantees `ctx.session.user` is not null.
 *
 * @see https://trpc.io/docs/procedures
 */
export const protectedProcedure = t.procedure
  .use(timingMiddleware)
  .use(async ({ ctx, next }) => {
    if (!ctx.session?.user) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    const redaction: Redaction = { hideEmails: false };
    const result = await next({
      ctx: {
        // infers the `session` as non-nullable
        session: { ...ctx.session, user: ctx.session.user },
        redaction,
      },
    });
    // A public repo is open to read, but its members' email addresses are
    // not: a caller who is not a member gets every `email` field blanked.
    if (result.ok && redaction.hideEmails) {
      return { ...result, data: redactEmails(result.data) };
    }
    return result;
  });

/**
 * Admin procedure
 *
 * Extends protectedProcedure to also verify the user has checkpointAdmin === true
 * and that this instance is the license manager.
 */
/**
 * Set by the repo access gate when the caller reads a repo only because it
 * is public; protectedProcedure then strips email addresses from the
 * response.
 */
export interface Redaction {
  hideEmails: boolean;
}

/**
 * A copy of `value` with every `email` property set to null. Walks plain
 * objects and arrays; Dates, BigInts, Buffers and other class instances are
 * kept as they are.
 */
export function redactEmails<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactEmails(item)) as T;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = key === "email" ? null : redactEmails(item);
    }
    return out as T;
  }
  return value;
}

export const adminProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  const user = await ctx.db.user.findUnique({
    where: { id: ctx.session.user.id },
    select: { checkpointAdmin: true },
  });
  if (!user?.checkpointAdmin) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Admin only" });
  }
  return next({ ctx });
});

export const licenseManagerAdminProcedure = adminProcedure.use(
  async ({ ctx, next }) => {
    if (!isLicenseManager()) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Admin is only available on the license manager instance",
      });
    }

    return next({ ctx });
  },
);

export type TRPCContextPublic = Awaited<ReturnType<typeof createTRPCContext>>;
export type TRPCContextPrivate = TRPCContextPublic & {
  session: NonNullable<TRPCContextPublic["session"]>;
  redaction?: Redaction;
};
