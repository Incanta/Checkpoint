import config from "@incanta/config";
import { TRPCError } from "@trpc/server";

/**
 * One switch for every development-only tool: `auth.devLogin` (mints a
 * non-expiring API token for any email), the `billingDev` router (rewrites
 * org billing state, lists every org), and simulated time in TimeManager.
 *
 * The switch is the config key `auth.dev.allow-dev-login`. It is false in
 * config/default and true in config/test, which the CI integration jobs use
 * (including runs of a production `next start` build), so the switch alone
 * cannot tell a CI box from a hosted deployment.
 *
 * Policy: the dev tools are refused, and the app refuses to start (see
 * instrumentation.ts), when the switch is on AND the instance is configured
 * to take real money, meaning any of:
 *   - a live Stripe secret key (`sk_live_` or restricted `rk_live_`)
 *   - `stripe.environment: production`
 * Stripe live mode is what a hosted production instance has and what no CI
 * job or developer machine has (CI runs with Stripe off; local billing work
 * uses sandbox keys).
 *
 * Being the license manager is deliberately not a refusal condition: Stripe
 * (and so everything the billingDev tools exercise) only runs on the license
 * manager, so local billing development needs a license-manager instance
 * with dev login on. Live keys are the signal that separates that from the
 * hosted service.
 */

const LIVE_KEY_PREFIXES = ["sk_live_", "rk_live_"];

export interface DevModeInputs {
  /** `auth.dev.allow-dev-login` */
  devLoginEnabled: boolean;
  /** `stripe.secret-key` with any secret reference resolved. */
  stripeSecretKey: string | null | undefined;
  /** `stripe.environment` */
  stripeEnvironment: string | null | undefined;
}

export interface DevModeVerdict {
  /** True when the dev tools may run. */
  allowed: boolean;
  /**
   * True when the switch is on in a configuration that must never have it:
   * the app should refuse to start.
   */
  misconfigured: boolean;
  /** Why the tools are refused, or null when they are allowed. */
  reason: string | null;
}

/** Pure policy: decides from config values alone. */
export function evaluateDevMode(inputs: DevModeInputs): DevModeVerdict {
  if (!inputs.devLoginEnabled) {
    return {
      allowed: false,
      misconfigured: false,
      reason: "Development tools are disabled (auth.dev.allow-dev-login)",
    };
  }

  const key = (inputs.stripeSecretKey ?? "").trim();
  if (LIVE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return {
      allowed: false,
      misconfigured: true,
      reason:
        "auth.dev.allow-dev-login is enabled on an instance with a live Stripe secret key",
    };
  }

  if ((inputs.stripeEnvironment ?? "").trim().toLowerCase() === "production") {
    return {
      allowed: false,
      misconfigured: true,
      reason:
        "auth.dev.allow-dev-login is enabled on an instance with stripe.environment set to production",
    };
  }

  return { allowed: true, misconfigured: false, reason: null };
}

function devLoginFlag(): boolean {
  try {
    return config.tryGet<boolean>("auth.dev.allow-dev-login") === true;
  } catch {
    return false;
  }
}

function tryGetString(key: string): string {
  try {
    return config.tryGet<string>(key) ?? "";
  } catch {
    return "";
  }
}

async function resolvedStripeSecretKey(): Promise<string> {
  const raw = tryGetString("stripe.secret-key");
  if (!raw) return "";
  try {
    return (await config.processSecrets<string>(raw)) ?? "";
  } catch {
    // An unresolvable reference is not a usable key, but the raw value may
    // still name a live key directly.
    return raw;
  }
}

/** Evaluates the policy against the running config, resolving secrets. */
export async function getDevModeVerdict(): Promise<DevModeVerdict> {
  return evaluateDevMode({
    devLoginEnabled: devLoginFlag(),
    stripeSecretKey: await resolvedStripeSecretKey(),
    stripeEnvironment: tryGetString("stripe.environment"),
  });
}

/**
 * Synchronous form for code that cannot await. Uses the raw secret-key
 * value, so a live key behind a secret reference is only caught by the
 * async form (which every tRPC entry point and the startup check use).
 */
export function isDevModeAllowedSync(): boolean {
  return evaluateDevMode({
    devLoginEnabled: devLoginFlag(),
    stripeSecretKey: tryGetString("stripe.secret-key"),
    stripeEnvironment: tryGetString("stripe.environment"),
  }).allowed;
}

/** Throws FORBIDDEN unless the dev tools may run on this instance. */
export async function assertDevModeAllowed(): Promise<void> {
  const verdict = await getDevModeVerdict();
  if (!verdict.allowed) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: verdict.misconfigured
        ? "Development tools are refused on a production instance"
        : "Development tools are only available when auth.dev.allow-dev-login is enabled",
    });
  }
}

/**
 * Startup check. Returns an error message when the app must not start, or
 * null. It does not log; the caller decides how to report.
 */
export async function checkDevModeAtStartup(): Promise<string | null> {
  const verdict = await getDevModeVerdict();
  if (verdict.misconfigured) {
    return `Refusing to start: ${verdict.reason}. Development login must never be enabled on a production instance.`;
  }
  return null;
}
