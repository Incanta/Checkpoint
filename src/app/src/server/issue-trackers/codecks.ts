import { buildFetchers, CodecksApiError } from "@codecks/fetch";
import { buildIssueUrlTemplate, fillIssueUrl } from "~/lib/issue-refs";
import {
  TrackerError,
  type ExternalIssue,
  type TrackerAdapter,
  type TrackerConfigWithSecret,
} from "./types";

// Codecks API tokens: organization tokens (cdxat_...) or personal tokens
// (cdxut_...), sent as `Authorization: Bearer`. The legacy X-Auth-Token
// header stops working on 2026-12-31.
const API_TOKEN_PATTERN = /^cdx[au]t_/;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_CARDS = 100;

// Codecks shows a card's accountSeq as a short code after "$", e.g. "$12a".
// It's a bijective base-28 encoding over a "pronounce-safe" alphabet (no 0,
// b, d, l, m, n, p, t), offset so every code has at least 3 characters:
// accountSeq 1 is "111". Ported from the gist the API Reference links to:
// https://gist.github.com/danielberndt/19857421171dbb07a3681f0ea6634049
const SEQ_ALPHABET = "123456789acefghijkoqrsuvwxyz";
const SEQ_BASE = SEQ_ALPHABET.length;
const SEQ_START = SEQ_BASE * (SEQ_BASE + 1) - 1;

// Returns the short code without the "$" prefix, e.g. "12a".
export function accountSeqToCode(accountSeq: number): string {
  let q = accountSeq + SEQ_START + 1;
  let code = "";
  do {
    q -= 1;
    code = SEQ_ALPHABET[q % SEQ_BASE] + code;
    q = Math.floor(q / SEQ_BASE);
  } while (q > 0);
  return code;
}

// Inverse of accountSeqToCode. Accepts an optional "$" prefix; returns null
// for anything that isn't a valid code.
export function codeToAccountSeq(code: string): number | null {
  const digits = code.startsWith("$") ? code.slice(1) : code;
  if (!digits) return null;
  let value = 0;
  for (let i = 0; i < digits.length; i++) {
    const index = SEQ_ALPHABET.indexOf(digits[i]!);
    if (index < 0) return null;
    value = i === 0 ? index : (value + 1) * SEQ_BASE + index;
  }
  const seq = value - SEQ_START;
  return seq >= 1 ? seq : null;
}

// @codecks/fetch types timestamps as Date, but its loader (2.1.0) passes the
// API's ISO strings through unchanged, so accept either.
function toIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string" && value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function toTrackerError(error: unknown): TrackerError {
  if (error instanceof TrackerError) return error;
  if (error instanceof CodecksApiError) {
    if (error.status === 401 || error.status === 403) {
      return new TrackerError(
        "auth",
        "Codecks rejected the configured API token. Check that it hasn't expired and can read the organization's cards.",
      );
    }
    if (error.code === "token_account_mismatch") {
      return new TrackerError(
        "auth",
        "The Codecks API token belongs to a different organization than the configured subdomain.",
      );
    }
    if (error.status === 429) {
      return new TrackerError(
        "other",
        "Codecks is rate limiting requests. Try again in a few seconds.",
      );
    }
    return new TrackerError(
      "other",
      `Codecks returned an unexpected error (HTTP ${error.status}).`,
    );
  }
  return new TrackerError(
    "network",
    "Could not reach Codecks. Check your network connection.",
  );
}

export const codecksAdapter: TrackerAdapter = {
  validateConfig(cfg, hasStoredToken) {
    if (!cfg.codecksSubdomain) return "Codecks subdomain is required";
    if (!cfg.token && !hasStoredToken) return "Codecks API token is required";
    if (cfg.token && !API_TOKEN_PATTERN.test(cfg.token)) {
      return "Codecks API tokens start with cdxat_ or cdxut_. Create one under Organization Settings > Integrations > API Tokens.";
    }
    return null;
  },

  async listIssues(cfg: TrackerConfigWithSecret): Promise<ExternalIssue[]> {
    // A token saved before the switch to API tokens is a legacy session
    // token, which buildFetchers refuses.
    if (!API_TOKEN_PATTERN.test(cfg.token)) {
      throw new TrackerError(
        "auth",
        "The saved Codecks token is a legacy token. Replace it with an API token (cdxat_ or cdxut_) from Organization Settings > Integrations > API Tokens.",
      );
    }

    const urlTemplate = buildIssueUrlTemplate("CODECKS", cfg)!;
    const { fetchFromRoot } = buildFetchers({
      token: cfg.token,
      // Optional with API tokens; sending it makes Codecks refuse a token
      // from another organization instead of listing the wrong cards.
      headers: { "X-Account": cfg.codecksSubdomain! },
      timeout: FETCH_TIMEOUT_MS,
    });

    let cards;
    try {
      const result = await fetchFromRoot({
        account: {
          relations: {
            cards: {
              fields: ["accountSeq", "title", "status", "lastUpdatedAt"],
              filter: { visibility: "default" },
              orderBy: "-lastUpdatedAt",
              limit: MAX_CARDS,
              relations: {
                assignee: { fields: ["name"] },
              },
            },
          },
        },
      });
      cards = result.account.cards;
    } catch (error) {
      throw toTrackerError(error);
    }

    return cards.map((card) => {
      const code = accountSeqToCode(card.accountSeq);
      return {
        id: code,
        displayId: `$${code}`,
        title: card.title || `$${code}`,
        status: card.status ?? null,
        type: null,
        url: fillIssueUrl(urlTemplate, code),
        assignee: card.assignee?.name ?? null,
        labels: [],
        updatedAt: toIsoTimestamp(card.lastUpdatedAt),
      };
    });
  },
};
