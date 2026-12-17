import { Logger } from "../logging.js";

/**
 * What the core server found when asked to check a block a pull found
 * damaged (POST /report-damaged-block).
 */
export interface DamagedBlockReport {
  damaged: boolean;
  problem?: string;
  /** The user whose submit uploaded the block, when the server knows. */
  uploadedBy?: string | null;
  /** That submit's version index, when the server knows. */
  versionIndex?: string | null;
}

/**
 * Reports a block a pull found damaged, so the server checks it and, if it
 * really is damaged, stops offering it for reuse. Never throws: a report that
 * cannot be made leaves the pull's own error to speak for itself.
 */
export async function reportDamagedBlock(
  serverUrl: string,
  storageToken: string,
  block: string,
): Promise<DamagedBlockReport | null> {
  try {
    const response = await fetch(
      `${serverUrl.replace(/\/$/, "")}/report-damaged-block`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${storageToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ block }),
      },
    );
    if (!response.ok) {
      Logger.warn(
        `[damaged-block] Reporting ${block} failed: HTTP ${response.status} ${await response.text()}`,
      );
      return null;
    }
    return (await response.json()) as DamagedBlockReport;
  } catch (e) {
    Logger.warn(
      `[damaged-block] Reporting ${block} failed: ${(e as Error).message}`,
    );
    return null;
  }
}

/**
 * The error a pull ends with when it found a damaged block, with what the
 * server said about it.
 */
export function describeDamagedBlock(
  block: string,
  step: string,
  report: DamagedBlockReport | null,
): string {
  if (!report) {
    return `${step}. The block could not be reported to the server; try the pull again, and tell a repository admin if it keeps failing.`;
  }
  if (!report.damaged) {
    return `${step}. The server found block ${block} intact, so it was damaged on the way here or on this machine; try the pull again.`;
  }
  const origin = report.uploadedBy
    ? ` It was uploaded by user ${report.uploadedBy}${report.versionIndex ? ` with version ${report.versionIndex}` : ""}.`
    : "";
  return `${step}. The server confirmed block ${block} is damaged and will no longer reuse it.${origin} Files that use it cannot be restored from this repository; whoever still has them should submit them again.`;
}
