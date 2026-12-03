// Unit tests for the Codecks issue tracker adapter: the "$" short-code
// encoding of card accountSeq numbers, config validation, and listIssues
// against a stubbed fetch (auth headers, the query @codecks/fetch builds,
// response mapping, and error translation). No real Codecks account needed.

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  accountSeqToCode,
  codeToAccountSeq,
  codecksAdapter,
} from "~/server/issue-trackers/codecks";
import {
  TrackerError,
  type TrackerConfigWithSecret,
} from "~/server/issue-trackers/types";

const CARDS_KEY =
  'cards({"visibility":"default","$limit":100,"$order":"-lastUpdatedAt"})';

const CFG: TrackerConfigWithSecret = {
  codecksSubdomain: "acme",
  token: "cdxat_abc_secret",
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// A normalized query answer, the shape the Codecks API sends back.
function cardsResponse(
  cards: Array<{
    cardId: string;
    accountSeq: number;
    title: string;
    status: string;
    lastUpdatedAt: string;
    assignee: string | null;
  }>,
  users: Record<string, { id: string; name: string }> = {},
) {
  return {
    _root: { account: "acc1" },
    account: { acc1: { id: "acc1", [CARDS_KEY]: cards.map((c) => c.cardId) } },
    card: Object.fromEntries(cards.map((c) => [c.cardId, c])),
    user: users,
  };
}

function stubFetch(response: Response | (() => never)) {
  const fetchMock = vi.fn(async () => {
    if (typeof response === "function") response();
    return response as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function listIssuesError(
  cfg: TrackerConfigWithSecret = CFG,
): Promise<TrackerError> {
  try {
    await codecksAdapter.listIssues(cfg);
  } catch (error) {
    expect(error).toBeInstanceOf(TrackerError);
    return error as TrackerError;
  }
  throw new Error("listIssues did not throw");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("accountSeqToCode / codeToAccountSeq", () => {
  it("encodes the first card as 111", () => {
    expect(accountSeqToCode(1)).toBe("111");
    expect(codeToAccountSeq("111")).toBe(1);
  });

  it("round-trips every number up to 50,000", () => {
    for (let seq = 1; seq <= 50_000; seq++) {
      expect(codeToAccountSeq(accountSeqToCode(seq))).toBe(seq);
    }
  });

  it("produces increasing codes in the order Codecks shows them", () => {
    // Consecutive codes seen on a real account: z is the last digit and
    // 0 is never used, so 14z is followed by 151 and 15z by 161.
    const pairs = [
      ["14z", "151"],
      ["15z", "161"],
      ["16u", "16v"],
      ["159", "15a"],
      ["15a", "15c"],
    ] as const;
    for (const [before, after] of pairs) {
      expect(codeToAccountSeq(after)).toBe(codeToAccountSeq(before)! + 1);
      expect(accountSeqToCode(codeToAccountSeq(before)! + 1)).toBe(after);
    }
  });

  it("only uses the pronounce-safe alphabet", () => {
    for (let seq = 1; seq <= 5_000; seq++) {
      expect(accountSeqToCode(seq)).toMatch(/^[1-9acefghijkoqrsuvwxyz]{3,}$/);
    }
  });

  it("accepts a $ prefix", () => {
    expect(codeToAccountSeq("$16x")).toBe(codeToAccountSeq("16x"));
  });

  it("returns null for invalid codes", () => {
    expect(codeToAccountSeq("")).toBeNull();
    expect(codeToAccountSeq("$")).toBeNull();
    expect(codeToAccountSeq("10a")).toBeNull(); // 0 isn't a digit
    expect(codeToAccountSeq("1b1")).toBeNull(); // b isn't a digit
    expect(codeToAccountSeq("16X")).toBeNull(); // codes are lowercase
    expect(codeToAccountSeq("zz")).toBeNull(); // would be seq 0
  });
});

describe("codecksAdapter.validateConfig", () => {
  it("requires a subdomain", () => {
    expect(codecksAdapter.validateConfig({ token: "cdxat_a_b" }, false)).toBe(
      "Codecks subdomain is required",
    );
  });

  it("requires a token unless one is stored", () => {
    expect(
      codecksAdapter.validateConfig({ codecksSubdomain: "acme" }, false),
    ).toBe("Codecks API token is required");
    expect(
      codecksAdapter.validateConfig({ codecksSubdomain: "acme" }, true),
    ).toBeNull();
  });

  it("accepts organization and personal API tokens", () => {
    for (const token of ["cdxat_a_b", "cdxut_a_b"]) {
      expect(
        codecksAdapter.validateConfig(
          { codecksSubdomain: "acme", token },
          false,
        ),
      ).toBeNull();
    }
  });

  it("rejects a legacy session token", () => {
    expect(
      codecksAdapter.validateConfig(
        { codecksSubdomain: "acme", token: "3f9a0c-legacy-session" },
        false,
      ),
    ).toMatch(/cdxat_ or cdxut_/);
  });
});

describe("codecksAdapter.listIssues", () => {
  it("queries with a Bearer token and maps cards", async () => {
    const fetchMock = stubFetch(
      jsonResponse(
        200,
        cardsResponse(
          [
            {
              cardId: "c1",
              accountSeq: codeToAccountSeq("16x")!,
              title: "Campaign card",
              status: "started",
              lastUpdatedAt: "2026-11-30T10:00:00.000Z",
              assignee: "u1",
            },
            {
              cardId: "c2",
              accountSeq: 1,
              title: "",
              status: "not_started",
              lastUpdatedAt: "2026-11-29T10:00:00.000Z",
              assignee: null,
            },
          ],
          { u1: { id: "u1", name: "alice" } },
        ),
      ),
    );

    const issues = await codecksAdapter.listIssues(CFG);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.codecks.io/");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer cdxat_abc_secret");
    expect(headers.get("X-Account")).toBe("acme");
    expect(headers.has("X-Auth-Token")).toBe(false);
    expect(JSON.parse(init.body as string)).toEqual({
      query: {
        _root: [
          {
            account: [
              {
                [CARDS_KEY]: [
                  "accountSeq",
                  "title",
                  "status",
                  "lastUpdatedAt",
                  { assignee: ["name"] },
                ],
              },
            ],
          },
        ],
      },
    });

    expect(issues).toEqual([
      {
        id: "16x",
        displayId: "$16x",
        title: "Campaign card",
        status: "started",
        type: null,
        url: "https://acme.codecks.io/card/16x",
        assignee: "alice",
        labels: [],
        updatedAt: "2026-11-30T10:00:00.000Z",
      },
      {
        id: "111",
        displayId: "$111",
        title: "$111",
        status: "not_started",
        type: null,
        url: "https://acme.codecks.io/card/111",
        assignee: null,
        labels: [],
        updatedAt: "2026-11-29T10:00:00.000Z",
      },
    ]);
  });

  it("returns an empty list when the account has no cards", async () => {
    stubFetch(jsonResponse(200, cardsResponse([])));
    expect(await codecksAdapter.listIssues(CFG)).toEqual([]);
  });

  it("refuses a saved legacy token without calling Codecks", async () => {
    const fetchMock = stubFetch(jsonResponse(200, cardsResponse([])));
    const error = await listIssuesError({ ...CFG, token: "legacy-session" });
    expect(error.kind).toBe("auth");
    expect(error.message).toMatch(/legacy token/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, { message: "invalid_token" }],
    [401, { message: "token_expired" }],
    [403, { error: "missing_scope", requiredScope: "card:read" }],
  ])("reports HTTP %i as an auth error", async (status, body) => {
    stubFetch(jsonResponse(status, body));
    const error = await listIssuesError();
    expect(error.kind).toBe("auth");
    expect(error.message).toMatch(/rejected the configured API token/);
  });

  it("reports a token from another organization as an auth error", async () => {
    stubFetch(jsonResponse(400, { error: "token_account_mismatch" }));
    const error = await listIssuesError();
    expect(error.kind).toBe("auth");
    expect(error.message).toMatch(/different organization/);
  });

  it("reports rate limiting", async () => {
    stubFetch(jsonResponse(429, { message: "rate_limit" }));
    const error = await listIssuesError();
    expect(error.kind).toBe("other");
    expect(error.message).toMatch(/rate limiting/);
  });

  it("reports other HTTP errors with their status", async () => {
    stubFetch(new Response("boom", { status: 500 }));
    const error = await listIssuesError();
    expect(error.kind).toBe("other");
    expect(error.message).toMatch(/HTTP 500/);
  });

  it("reports a failed request as a network error", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    const error = await listIssuesError();
    expect(error.kind).toBe("network");
  });

  it("never puts the token in an error message", async () => {
    for (const status of [400, 401, 403, 429, 500]) {
      stubFetch(jsonResponse(status, { error: "x" }));
      const error = await listIssuesError();
      expect(error.message).not.toContain(CFG.token);
    }
  });
});
