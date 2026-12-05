#!/usr/bin/env node
// Read-only npm registry lookups for @checkpointvcs/longtail-addon.
//
// Shared by check-addon-version.js (dist-tags, and the commit a version was
// published from) and resolve-release-components.js (is a version already
// published, so CD knows whether to build it or reuse it).
//
// Not `npm view`: npm is a .cmd shim on Windows that execFileSync cannot spawn
// without a shell, and routing constants through a shell earns a Node
// deprecation warning for no benefit. This also works where npm is not on PATH.
//
// Not `fetch` either. Its keep-alive sockets stay in a pool after the response,
// and calling process.exit() with one of those handles still open aborts the
// process on Windows ("Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)"),
// turning a clean run into exit 127. `agent: false` opens a socket per request
// and closes it, so the event loop drains and the real exit code stands.
//
// Assumes the public registry, which is where the package lives (it is
// published with --access public).
//
// Usage as a CLI:
//   node scripts/addon-registry.js published <version>
//     exit 0: published, 1: not published, 2: registry error

const https = require("https");

const ADDON_NAME = "@checkpointvcs/longtail-addon";
const REGISTRY = "https://registry.npmjs.org";

/**
 * GET a registry document. Resolves to the parsed JSON, or null on a 404.
 * Rejects on any other status or a network failure.
 */
function getJson(urlPath, accept = "application/json") {
  const url = `${REGISTRY}/${urlPath}`;
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        agent: false,
        timeout: 30_000,
        headers: { accept, "user-agent": "checkpoint-addon-registry" },
      },
      (res) => {
        if (res.statusCode === 404) {
          res.resume();
          resolve(null);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} from ${url}`));
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () =>
      req.destroy(new Error(`registry request timed out: ${url}`)),
    );
    req.on("error", reject);
  });
}

const encodedName = ADDON_NAME.replace("/", "%2f");

/** The package's dist-tags, or null if the package does not exist. */
async function fetchDistTags() {
  const doc = await getJson(
    encodedName,
    "application/vnd.npm.install-v1+json",
  );
  return doc ? (doc["dist-tags"] ?? null) : null;
}

/**
 * The published manifest for one version, or null if that version was never
 * published. npm records `gitHead`, the commit the tarball was packed from,
 * whenever the package directory is inside a git checkout, which is how CD and
 * manual publishes both run.
 */
async function fetchVersionManifest(version) {
  return getJson(`${encodedName}/${encodeURIComponent(version)}`);
}

async function isPublished(version) {
  return (await fetchVersionManifest(version)) !== null;
}

module.exports = {
  ADDON_NAME,
  fetchDistTags,
  fetchVersionManifest,
  isPublished,
};

if (require.main === module) {
  const [command, version] = process.argv.slice(2);
  if (command !== "published" || !version) {
    console.error("usage: node scripts/addon-registry.js published <version>");
    process.exitCode = 2;
  } else {
    isPublished(version).then(
      (published) => {
        console.log(
          `${ADDON_NAME}@${version} is ${published ? "" : "not "}published`,
        );
        process.exitCode = published ? 0 : 1;
      },
      (err) => {
        console.error(`registry lookup failed: ${err.message ?? err}`);
        process.exitCode = 2;
      },
    );
  }
}
