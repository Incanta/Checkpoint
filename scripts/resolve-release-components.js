#!/usr/bin/env node
// Final say on which CD components build, after change detection and version
// resolution.
//
// detect-changed-components.js answers "which sources moved since each
// component's marker tag". For the nightly stream that is the whole answer,
// and this script passes it through untouched.
//
// The release stream needs two more facts, because the markers are shared with
// the nightly stream (a nightly has usually already built every change, so
// detection alone would often find nothing to release):
//
//   1. Is the target addon version already on npm? If so it is REUSED, never
//      rebuilt: npm refuses to republish a version, so trying fails the run
//      after the four-OS native build. If not, it is built and published,
//      whether or not its sources moved.
//
//   2. Was the run left on components "auto"? Then server, client and vscode
//      all build. Their markers usually sit where last night's nightly left
//      them, so "changed since the marker" says nothing about what this
//      release has not shipped yet. An explicit components list is respected.
//
//   3. Does the run change a version? A new server/client version means every
//      component that carries it must be rebuilt to carry it (server, client,
//      vscode). A new addon (published here or merely re-pinned to one that
//      already exists) changes what server and client bundle, so both rebuild;
//      vscode does not bundle the addon (see release-config.json).
//
// Usage:
//   node scripts/resolve-release-components.js --stream nightly|release
//     --addon-version <v> --app-bump true|false --addon-bump true|false
//     --components-auto true|false
//     --detected-longtail-addon true|false --detected-server true|false
//     --detected-client true|false --detected-vscode true|false
//
// Writes longtail_addon / server / client / vscode / addon_published / any to
// GITHUB_OUTPUT and a table to GITHUB_STEP_SUMMARY when those are set.

const fs = require("fs");
const { ADDON_NAME, isPublished } = require("./addon-registry.js");

const opts = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith("--")) {
    console.error(`unexpected argument: ${a}`);
    process.exit(1);
  }
  const eq = a.indexOf("=");
  if (eq !== -1) opts[a.slice(2, eq)] = a.slice(eq + 1);
  else opts[a.slice(2)] = argv[++i];
}

const bool = (name) => {
  const v = opts[name];
  if (v !== "true" && v !== "false") {
    console.error(`--${name} must be true or false, got "${v}"`);
    process.exit(1);
  }
  return v === "true";
};

const stream = opts.stream;
if (stream !== "nightly" && stream !== "release") {
  console.error("--stream must be nightly or release");
  process.exit(1);
}

const detected = {
  "longtail-addon": bool("detected-longtail-addon"),
  server: bool("detected-server"),
  client: bool("detected-client"),
  vscode: bool("detected-vscode"),
};

/** name -> { build, reason } */
const decisions = {};
for (const [name, on] of Object.entries(detected)) {
  decisions[name] = {
    build: on,
    reason: on ? "change detection" : "no changes since its marker",
  };
}

function force(name, reason) {
  if (decisions[name].build) {
    decisions[name].reason += `; ${reason}`;
  } else {
    decisions[name] = { build: true, reason };
  }
}

async function main() {
  let addonPublished = null;

  if (stream === "release") {
    const addonVersion = opts["addon-version"];
    const appBump = bool("app-bump");
    const addonBump = bool("addon-bump");
    const componentsAuto = bool("components-auto");
    if (!addonVersion) {
      console.error("--addon-version is required for the release stream");
      process.exit(1);
    }

    try {
      addonPublished = await isPublished(addonVersion);
    } catch (err) {
      // A release must not guess: guessing "not published" fails the run at
      // publish time, guessing "published" ships without the addon.
      console.error(
        `Could not ask the npm registry whether ${ADDON_NAME}@${addonVersion} exists: ${err.message ?? err}`,
      );
      process.exit(1);
    }

    decisions["longtail-addon"] = addonPublished
      ? {
          build: false,
          reason: `${addonVersion} is already on npm; reusing it`,
        }
      : {
          build: true,
          reason: `${addonVersion} is not on npm yet`,
        };

    if (componentsAuto) {
      for (const name of ["server", "client", "vscode"]) {
        force(name, "release builds every app component");
      }
    }
    if (appBump) {
      for (const name of ["server", "client", "vscode"]) {
        force(name, "new server/client version");
      }
    }
    if (!addonPublished || addonBump) {
      for (const name of ["server", "client"]) {
        force(name, `bundles addon ${addonVersion}`);
      }
    }
  }

  const any = Object.values(decisions).some((d) => d.build);

  for (const [name, d] of Object.entries(decisions)) {
    console.log(`  ${d.build ? "BUILD " : "skip  "} ${name.padEnd(16)} ${d.reason}`);
  }
  console.log(any ? "=> at least one component builds" : "=> nothing to do");

  if (process.env.GITHUB_OUTPUT) {
    const lines = [`any=${any}`];
    for (const [name, d] of Object.entries(decisions)) {
      lines.push(`${name.replace(/-/g, "_")}=${d.build}`);
    }
    lines.push(`addon_published=${addonPublished === true}`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = Object.entries(decisions)
      .map(([n, d]) => `| ${n} | ${d.build ? "build" : "skip"} | ${d.reason} |`)
      .join("\n");
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### CD components (${stream})\n\n| Component | Decision | Why |\n| --- | --- | --- |\n${rows}\n\n`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
