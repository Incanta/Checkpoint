import { z } from "zod";
import crypto from "crypto";
import { createTRPCRouter, publicProcedure } from "~/server/api/trpc";
import { assertDevModeAllowed } from "~/server/dev-mode";

export const authRouter = createTRPCRouter({
  /**
   * Development-only endpoint to create an API token for automated testing.
   * This bypasses OAuth flow and allows creating a session directly.
   *
   * Gated by server/dev-mode.ts: off unless auth.dev.allow-dev-login is set,
   * and refused on an instance configured for live Stripe payments.
   */
  devLogin: publicProcedure
    .input(
      z.object({
        email: z.string().email(),
        deviceCode: z.string().optional(),
        tokenName: z.string().default("dev-test-token"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertDevModeAllowed();

      // Find or create the user
      let user = await ctx.db.user.findUnique({
        where: { email: input.email },
      });

      if (!user) {
        // Create a new user for testing
        user = await ctx.db.user.create({
          data: {
            email: input.email,
            name: input.email.split("@")[0],
            username: input.email.split("@")[0]?.replace(/[^a-zA-Z0-9]/g, "_"),
          },
        });
      }

      // Generate a new API token
      const token = crypto.randomBytes(32).toString("hex");

      const apiToken = await ctx.db.apiToken.create({
        data: {
          name: input.tokenName,
          token,
          deviceCode: input.deviceCode ?? null,
          userId: user.id,
          expiresAt: null, // Never expires for dev tokens
        },
      });

      return {
        apiToken: apiToken.token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          username: user.username,
        },
      };
    }),
});
