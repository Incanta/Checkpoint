import LanBenchmarks from "@/components/LanBenchmarks";
import BenchmarkChart from "@/components/BenchmarkChart";
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

const RESULTS_DIR = path.join(process.cwd(), "public", "benchmark-results");

// When the benchmark results were last updated, read at build time (this is a
// server component in a static export). The last commit touching the results
// is the reliable source, since a fresh checkout resets file mtimes; the
// deploy workflow fetches full history for this. Uncommitted local changes, or
// no git at all, fall back to the newest file mtime.
function getResultsUpdatedAt(): Date | null {
  try {
    const dirty = execFileSync(
      "git",
      ["status", "--porcelain", "--", RESULTS_DIR],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!dirty) {
      const committed = execFileSync(
        "git",
        ["log", "-1", "--format=%cI", "--", RESULTS_DIR],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      if (committed) return new Date(committed);
    }
  } catch {
    // Not a git checkout; use file times below.
  }

  try {
    const times = readdirSync(RESULTS_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => statSync(path.join(RESULTS_DIR, f)).mtimeMs);
    return times.length > 0 ? new Date(Math.max(...times)) : null;
  } catch {
    return null;
  }
}

export default function PerformanceMetrics() {
  const updatedAt = getResultsUpdatedAt();

  return (
    <section id="performance" className="relative py-32 overflow-hidden">
      {/* Divider glow */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-2/3 h-px bg-gradient-to-r from-transparent via-primary/30 to-transparent" />

      <div className="mx-auto max-w-7xl px-6 lg:px-8">
        {/* Section header */}
        <div className="text-center mb-16">
          <p className="text-sm font-semibold uppercase tracking-wider text-primary mb-3">
            Performance
          </p>
          <h2 className="text-3xl sm:text-4xl font-bold tracking-tight mb-4">
            Benchmarked against the industry
          </h2>
          <p className="mx-auto max-w-2xl text-muted text-lg">
            Full submit and sync of the Unreal Engine{" "}
            <a
              href="https://www.fab.com/listings/c05aac82-4c1a-4e42-96b3-be668dc40fca"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary-light hover:underline"
            >
              Project Titan
            </a>{" "}
            gameplay template.
            <br />
            ~44 GB across ~190K files
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
          <LanBenchmarks />
          <BenchmarkChart />
        </div>

        {/* Footnote */}
        <p className="mt-8 text-center text-xs text-muted/50">
          Benchmarks performed using Checkpoint CLI on separate Linux client and
          server machines. You can find the benchmark run on{" "}
          <a
            href="https://github.com/Incanta/Checkpoint/actions/runs/28631254034"
            target="_blank"
          >
            GitHub
          </a>
          .
          {updatedAt && (
            <>
              <br />
              Results last updated{" "}
              <time dateTime={updatedAt.toISOString()}>
                {updatedAt.toLocaleDateString("en-US", {
                  year: "numeric",
                  month: "long",
                  day: "numeric",
                  timeZone: "UTC",
                })}
              </time>
              .
            </>
          )}
          <br />* Git struggled with the large number of small LFS files (due to
          Unreal Engine World Partition), causing very long push/pull times.
        </p>
      </div>
    </section>
  );
}
