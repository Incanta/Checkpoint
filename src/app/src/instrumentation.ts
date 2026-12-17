/**
 * Next.js instrumentation file - runs on server startup
 * @see https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation
 */

export async function register() {
  // Only log in server runtime, not edge
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { Logger } = await import("./server/logging");

    // IMPORTANT: initialize the Prisma query engine (and, with it, the
    // process-global OpenSSL state) BEFORE any native addon is loaded. The Rust
    // @checkpointvcs/longtail-addon initializes its own OpenSSL, which corrupts
    // the OpenSSL used by Prisma's in-process (library) query engine; if
    // longtail loads first, every Prisma TLS/connection attempt fails with
    // "Error opening a TLS connection: OpenSSL error". Connecting here makes
    // Prisma win the init race; once established, later longtail loads and new
    // pool connections are unaffected. See src/server/db.ts.
    try {
      const { db } = await import("~/server/db");
      await db.$connect();
    } catch (err) {
      Logger.error(
        `[db] Prisma initial connect failed: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      );
    }

    // Verify license manager key (Ed25519 via DNS TXT record)
    const { verifyLicenseManagerKey, isLicenseManager } =
      await import("~/server/license-utils");
    await verifyLicenseManagerKey();

    // Initialize the license client (no-op unless this is the license manager)
    const { initLicenseClient } = await import("~/server/license-client");
    await initLicenseClient();

    // Start weekly anonymous usage telemetry (self-hosted instances only;
    // self-gates on opt-out and on the license-manager instance).
    const { initTelemetryScheduler } =
      await import("~/server/telemetry/scheduler");
    initTelemetryScheduler();

    // Watch the configured release channel and email the operator when a newer
    // server build is published. Self-gates on updates.enabled; never installs.
    const { initUpdateScheduler } = await import("~/server/updates/scheduler");
    initUpdateScheduler();

    // Refuse to run with a missing or guessable storage signing key: every
    // storage token this app hands out would be forgeable. Checked before the
    // "[healthy]" line so nothing treats a misconfigured app as up.
    // Likewise a missing or guessable auth secret: every session would be.
    const { storageSigningKey } = await import("~/server/storage-signing-key");
    const { authSecret } = await import("~/server/auth-secret");
    try {
      await storageSigningKey();
      await authSecret();
    } catch (err) {
      Logger.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    // Refuse to run a production instance (live Stripe keys) with the dev
    // tools on: devLogin would hand out a token for any account. The policy
    // lives in server/dev-mode.ts.
    const { checkDevModeAtStartup, getDevModeVerdict } =
      await import("~/server/dev-mode");
    const devModeError = await checkDevModeAtStartup();
    if (devModeError) {
      Logger.error(devModeError);
      process.exit(1);
    }
    if ((await getDevModeVerdict()).allowed) {
      Logger.warn(
        "auth.dev.allow-dev-login is enabled: anyone who can reach this server can sign in as any user. Never enable it on a shared or production instance.",
      );
    }

    const { default: config } = await import("@incanta/config");

    const { SERVER_API, MIN_SERVER_API, SERVER_VERSION } =
      await import("~/server/api/api-version");

    Logger.log(`Checkpoint App:`);
    Logger.log(`  Version:      ${SERVER_VERSION}`);
    Logger.log(
      `  API version:  ${SERVER_API} (min supported: ${MIN_SERVER_API})`,
    );
    Logger.log(`  Port:         ${config.get<number>("server.listen-port")}`);
    Logger.log(`  Storage:      ${config.get<string>("storage.mode")}`);
    Logger.log(`  Database:     ${config.get<string>("db.provider")}`);
    Logger.log(`  SMTP:         ${config.get<boolean>("email.enabled")}`);
    Logger.log(
      `  Updates:      ${config.get<boolean>("updates.enabled")} (${config.get<string>("updates.channel")})`,
    );
    if (isLicenseManager()) {
      Logger.log(`  Stripe:      ${config.get<boolean>("stripe.enabled")}`);
      Logger.log(
        `  Newsletter:  ${config.get<boolean>("newsletter.kit.enabled")}`,
      );
    }

    Logger.log("[healthy] App is ready");
  }
}
