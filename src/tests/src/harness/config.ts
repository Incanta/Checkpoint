// In-memory test config that mocks `@incanta/config` for fast in-process
// tests. The vitest-setup file replaces `import config from "@incanta/config"`
// with an object that proxies to `testConfig` here. Tests can mutate it via
// `setConfig(key, value)` and reset via `resetConfig()` (called in the
// global beforeEach).
//
// Defaults represent the most common path through the app on the `main`
// branch: SeaweedFS storage, sqlite, dev login enabled. Tests that need a
// different shape override individual keys.

type ConfigValue =
  | string
  | number
  | boolean
  | string[]
  | number[]
  | Record<string, unknown>
  | null;

const testConfig: Map<string, ConfigValue> = new Map();

export function setConfig(key: string, value: ConfigValue): void {
  testConfig.set(key, value);
}

export function setConfigMany(values: Record<string, ConfigValue>): void {
  for (const [k, v] of Object.entries(values)) {
    testConfig.set(k, v);
  }
}

export function resetConfig(): void {
  testConfig.clear();
  applyDefaults();
}

function applyDefaults(): void {
  // Server / env
  setConfig("server.listen-port", 13000);
  setConfig("server.external-url", "https://app.test.local");

  // Auth: enable dev login by default so router tests can mint tokens.
  setConfig("auth.dev.allow-dev-login", true);
  setConfig("auth.invite-only", "admin");
  setConfig("auth.secret", "test-better-auth-secret-min-32-chars-long");
  setConfig("auth.email-password.enabled", true);
  setConfig("auth.email-password.passkeys", true);
  setConfig("auth.okta.enabled", false);
  setConfig("auth.auth0.enabled", false);
  setConfig("auth.google.enabled", false);
  setConfig("auth.microsoft-entra-id.enabled", false);
  setConfig("auth.keycloak.enabled", false);
  setConfig("auth.oidc.enabled", false);

  // Database
  setConfig("db.provider", "sqlite");
  setConfig("db.url", "file:./test.db");

  // Storage: local gateway mode (no external storage server in tests)
  setConfig("storage.mode", "local");
  setConfig("storage.backend-url.internal", "http://localhost:13001");
  setConfig("storage.backend-url.external", "http://localhost:13001");
  setConfig(
    "storage.jwt.signing-key",
    "fast-suite-only-storage-signing-key-0123456789",
  );
  setConfig("storage.token-expiration-seconds", 3600);
  setConfig("storage.deletion.retention-days", 30);
  // No storage server runs, so changelists name versions that exist nowhere.
  // src/api/version-index.test.ts turns the check back on.
  setConfig("storage.verify-version-index", false);
  // The instance's Longtail format (config/default/longtail.yaml).
  setConfig("longtail.target-chunk-size", 32768);
  setConfig("longtail.target-block-size", 8388608);
  setConfig("longtail.max-chunks-per-block", 1024);
  setConfig("longtail.min-block-usage-percent", 80);
  setConfig("longtail.hashing-algo", "blake3");
  setConfig("longtail.compression-algo", "zstd");
  // Tree blocks go to the TreeBlock table in tests (no storage server running).
  setConfig("state-tree.block-store", "postgres");
  setConfig("state-tree.block-cache-bytes", 64 * 1024 * 1024);
  // Every submit in the tests also rebuilds the tree and fails loudly on a
  // mismatch (see createChangelist), so the suite checks the incremental path.
  setConfig("state-tree.incremental", "strict");

  // Unmergeable content types. This list is also what resolves a file claim's
  // strength: binary means EXCLUSIVE, everything else ADVISORY. Kept to a
  // representative subset of config/default/binary-extensions.yaml rather than
  // the whole thing, since tests only need the distinction to exist.
  setConfig("binary-extensions.defaults", [
    ".uasset",
    ".umap",
    ".ubulk",
    ".png",
    ".jpg",
    ".tga",
    ".psd",
    ".wav",
    ".mp3",
    ".fbx",
    ".obj",
    ".blend",
  ]);

  // Logging: silence by default
  setConfig("logging.level", "error");
  // The app's server-side file reads (readFileAtChangelist) pass this to the
  // native addon, faked in tests.
  setConfig("logging.longtail-level", "error");

  // Email: disabled
  setConfig("email.enabled", false);
  setConfig("email.from.name", "Test");
  setConfig("email.from.address", "noreply@test.local");

  // ─────────────────────────────────────────────────────────────────
  // Premium-only defaults. Harmless on main (those modules don't read
  // these keys); required on premium so isStripeEnabled() / billing /
  // license code don't blow up on missing config.
  // ─────────────────────────────────────────────────────────────────

  setConfig("stripe.enabled", true);
  setConfig("stripe.secret-key", "sk_test_dummy");
  setConfig("stripe.publishable-key", "pk_test_dummy");
  setConfig("stripe.webhook-secret", "whsec_test_dummy_secret");
  setConfig("stripe.api-version", "");
  setConfig("stripe.environment", "sandbox");
  setConfig("stripe.trial.duration-days", 30);
  setConfig("stripe.delinquency.suspend-after-days", 5);
  setConfig("stripe.delinquency.delete-after-days", 14);
  setConfig("stripe.minimum-invoice.enabled", false);
  setConfig("stripe.minimum-invoice.cents", 500);
  setConfig("stripe.storage.free-tier-gb", 0);
  setConfig("stripe.storage.bucket-size-gb", 50);
  setConfig("stripe.storage.bucket-price-cents", 250);
  setConfig("stripe.card-expiry-notify-days", [30, 7]);

  // Meters
  setConfig("stripe.meters.write-users", "checkpoint_write_users");
  setConfig("stripe.meters.read-users", "checkpoint_read_users");
  setConfig("stripe.meters.storage-buckets", "checkpoint_storage_buckets");
  setConfig("stripe.meters.minimum-due", "checkpoint_minimum_due");

  // Prices (cloud)
  setConfig("stripe.prices.cloud.studio-write", "price_cloud_studio_write");
  setConfig("stripe.prices.cloud.studio-read", "price_cloud_studio_read");
  setConfig("stripe.prices.cloud.pro-write", "price_cloud_pro_write");
  setConfig("stripe.prices.cloud.pro-read", "price_cloud_pro_read");
  setConfig("stripe.prices.cloud.basic-write", "price_cloud_basic_write");
  setConfig("stripe.prices.cloud.basic-read", "price_cloud_basic_read");
  setConfig("stripe.prices.cloud.storage", "price_cloud_storage");
  setConfig("stripe.prices.cloud.minimum-due", "price_cloud_minimum_due");

  // Seat pricing. meter-reporting reads this as a single nested object.
  setConfig("stripe.seat-prices", {
    cloud: {
      basic: { write: 400, read: 200 },
      pro: { write: 900, read: 400 },
      studio: { write: 2400, read: 1200 },
    },
  });
}

// Apply defaults at module load so any test that imports the harness without
// calling resetConfig() still gets sensible values.
applyDefaults();

/** Object the vitest-setup wires in as the @incanta/config default export. */
export const testConfigShim = {
  get<T>(key: string): T {
    if (!testConfig.has(key)) {
      throw new Error(`Test config missing required key: ${key}`);
    }
    return testConfig.get(key) as T;
  },
  tryGet<T>(key: string): T | undefined {
    return testConfig.has(key) ? (testConfig.get(key) as T) : undefined;
  },
  async getWithSecrets<T>(key: string): Promise<T> {
    return this.get<T>(key);
  },
  async processSecrets(value: string): Promise<string> {
    return value;
  },
};
