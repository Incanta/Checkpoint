import express, { Router } from "express";
import { getStorageBackend } from "../storage/backend.js";
import {
  checkReportedBlock,
  isBlockHashText,
} from "../storage/block-reports.js";
import { loadedRepoIndex } from "../storage/index-segments.js";
import { verifyRepoToken, type RepoTokenResult } from "../utils/repo-token.js";
import { Logger } from "../logging.js";

// POST /report-damaged-block: a client found a block in storage that does not
// match its hashes (see block-reports.ts).
//
// Body (JSON): { "block": "0x<16 hex digits>" }
//
// The server checks the block itself and answers:
//   200 { "damaged": true, "problem", "uploadedBy", "versionIndex" }
//       the block is damaged and is now quarantined (uploadedBy and
//       versionIndex are null when no upload record names it)
//   200 { "damaged": false }  the block is sound as stored
//   404                       there is no such block
//   429                       too many reports from this user for this repo
//
// Any repo token will do, read or write: a reader is who finds a damaged block.

// Each report can cost a block download, so a user may make only so many per
// repo in a window.
const MAX_REPORTS = 30;
const WINDOW_MS = 60 * 60_000;
const reports = new Map<string, number[]>();

/** Forget the report counts (tests). */
export function clearReportLimits(): void {
  reports.clear();
}

function allowReport(key: string): boolean {
  const now = Date.now();
  const recent = (reports.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_REPORTS) {
    reports.set(key, recent);
    return false;
  }
  recent.push(now);
  reports.set(key, recent);
  return true;
}

export function routeReportDamagedBlock(): Router {
  const router = Router();

  router.post(
    "/report-damaged-block",
    (req, res, next) => {
      const auth = verifyRepoToken(req.headers["authorization"], false);
      if (!auth.ok) {
        res.status(auth.status).send(auth.message);
        return;
      }
      res.locals["repoToken"] = auth;
      next();
    },
    express.json({ limit: "4kb" }),
    async (req, res) => {
      const { claims, basePath } = res.locals["repoToken"] as Extract<
        RepoTokenResult,
        { ok: true }
      >;
      const block = (req.body as { block?: unknown } | undefined)?.block;
      if (!isBlockHashText(block)) {
        res
          .status(400)
          .send(
            'Expected { "block": "0x" followed by 16 lowercase hex digits }',
          );
        return;
      }
      if (!allowReport(`${claims.userId}:${claims.repoId}`)) {
        res.status(429).send("Too many damaged-block reports; try again later");
        return;
      }

      try {
        const backend = await getStorageBackend({
          bucket: `checkpoint-${claims.repoId}`,
        });
        const index = await loadedRepoIndex(backend, claims.repoId, basePath);
        const outcome = await checkReportedBlock(
          backend,
          basePath,
          block,
          index.hashIdentifier,
          claims.userId,
        );
        if (outcome.status === "missing") {
          res.status(404).send(`Block ${block} is not in storage`);
          return;
        }
        if (outcome.status === "sound") {
          Logger.info(
            `[report-damaged-block] ${block} in ${basePath} is sound (reported by ${claims.userId})`,
          );
          res.status(200).json({ damaged: false });
          return;
        }
        // Stop offering it from this server at once; others pick it up when
        // they next re-read the quarantine list.
        await index.refreshQuarantine({ fresh: true });
        res.status(200).json({
          damaged: true,
          problem: outcome.record.problem,
          uploadedBy: outcome.record.uploadedBy,
          versionIndex: outcome.record.versionIndex,
        });
      } catch (e) {
        Logger.error(`[report-damaged-block] ${(e as Error).message}`);
        res
          .status(503)
          .send(`Could not check the block: ${(e as Error).message}`);
      }
    },
  );

  return router;
}
