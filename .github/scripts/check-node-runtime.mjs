// Is the Node.js in the Dockerfile's pinned base image known to be vulnerable?
//
//   node .github/scripts/check-node-runtime.mjs [path/to/Dockerfile]
//
// Two rules, both from Node's own data:
//   - a later release in the same line is marked as a security release
//   - the line is past its end of life, so it gets no more of them
//
// There is no severity in that data, so any security release counts.
//
// The version comes from running the image, not from reading the tag: when both
// are given, Docker uses the digest and ignores the tag.
//
// Exit code: 0 fine, 1 vulnerable, 2 could not tell.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const getJson = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
};

const parse = (v) => {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) throw new Error(`unexpected version ${v}`);
  return m.slice(1).map(Number);
};

const later = (a, b) => {
  const i = a.findIndex((n, k) => n !== b[k]);
  return i !== -1 && a[i] > b[i];
};

const main = async () => {
  const dockerfile = readFileSync(process.argv[2] ?? "Dockerfile", "utf8");
  const pins = [...dockerfile.matchAll(/^FROM\s+node:(\S+)/gim)];
  const pin =
    pins.length === 1 &&
    /^(\d+\.\d+\.\d+)-\S+@sha256:[0-9a-f]{64}$/.exec(pins[0][1]);
  if (!pin) {
    throw new Error(
      "expected exactly one FROM node:<x.y.z>-<variant>@sha256:<digest>",
    );
  }

  const current = execFileSync(
    "docker",
    ["run", "--rm", "--entrypoint", "node", `node:${pins[0][1]}`, "-p", "process.version"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ).trim();
  if (current !== `v${pin[1]}`) {
    throw new Error(`the tag says ${pin[1]} but the digest is Node ${current}`);
  }

  const version = parse(current);
  const line = `v${version[0]}`;
  const releases = await getJson("https://nodejs.org/dist/index.json");
  const schedule = await getJson(
    "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json",
  );
  const end = schedule[line]?.end;
  if (!releases.some((r) => r.version === current) || !end) {
    throw new Error(`Node's release data does not list ${current}`);
  }

  const problems = releases
    .filter((r) => r.security && r.version.startsWith(`${line}.`))
    .filter((r) => later(parse(r.version), version))
    .map(
      (r) =>
        `- Security release ${r.version} (${r.date}) came out after it: ` +
        `[release notes](https://nodejs.org/en/blog/release/${r.version})`,
    );
  if (new Date(end) <= new Date()) {
    problems.push(`- Node ${version[0]} reached end of life on ${end}.`);
  }

  if (problems.length === 0) {
    console.log(`Node ${current} has no later security release.`);
    return 0;
  }
  console.log(`The Dockerfile pins Node ${current}, which needs updating.\n`);
  console.log(problems.join("\n"));
  return 1;
};

try {
  process.exitCode = await main();
} catch (error) {
  console.log(`Could not check the Node.js runtime: ${error.message}`);
  process.exitCode = 2;
}
