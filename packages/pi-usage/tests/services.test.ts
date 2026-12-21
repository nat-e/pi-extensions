import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { chatgpt, parseChatgptUsage } from "../src/services/chatgpt.ts";
import { claude, parseClaudeUsage } from "../src/services/claude.ts";
import { google, parseGoogleQuota, parseProjectId } from "../src/services/google.ts";
import {
  type FetchJson,
  HttpError,
  type JsonRequest,
  TokenRejectedError,
  type UsageService,
} from "../src/services/service.ts";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), "utf8"));
}

/** Returns a FetchJson that answers each request in turn and records them. */
function scriptedFetch(...answers: (unknown | Error)[]) {
  const requests: { url: string; request: JsonRequest }[] = [];
  const fetchJson: FetchJson = async (url, request) => {
    requests.push({ url, request });
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fetchJson, requests };
}

/** Returns why `service` rejects `token`, after checking it sent no request. */
async function rejection(service: UsageService, token: string): Promise<string> {
  const { fetchJson, requests } = scriptedFetch();
  const error = await service.fetchWindows(token, fetchJson).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(error instanceof TokenRejectedError, `expected a rejection, got ${error}`);
  assert.deepEqual(requests, []);
  return error.message;
}

/** Returns a JWT-shaped token carrying `claims`, as ChatGPT's access tokens do. */
function jwt(claims: object): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "RS256" })}.${encode(claims)}.signature`;
}

describe("Claude", () => {
  it("matches Anthropic's API by host", () => {
    assert.equal(claude.matchesBaseUrl("https://api.anthropic.com"), true);
    assert.equal(claude.matchesBaseUrl("https://api.anthropic.com/v1"), true);
    assert.equal(claude.matchesBaseUrl("https://opencode.ai/inference/anthropic"), false);
    assert.equal(claude.matchesBaseUrl("not a url"), false);
  });

  it("rejects API keys before any request", async () => {
    assert.match(await rejection(claude, "sk-ant-api03-abc"), /API key/);
  });

  it("reads the limits list first", () => {
    assert.deepEqual(parseClaudeUsage(fixture("claude-limits")), [
      { label: "Session", usedPercent: 48, resetsAt: new Date("2026-12-21T15:40:00Z") },
      { label: "Week", usedPercent: 21, resetsAt: new Date("2026-12-25T09:00:00Z") },
    ]);
  });

  it("falls back to the top-level fields, skipping null ones", () => {
    assert.deepEqual(parseClaudeUsage(fixture("claude-top-level")), [
      { label: "Week", usedPercent: 92, resetsAt: new Date("2026-12-21T09:00:00Z") },
    ]);
  });

  it("returns no windows for an unknown shape", () => {
    assert.deepEqual(parseClaudeUsage({ limits: "none" }), []);
    assert.deepEqual(parseClaudeUsage(null), []);
  });

  it("clamps and rounds percentages, and keeps a missing reset undefined", () => {
    assert.deepEqual(parseClaudeUsage({ limits: [{ kind: "session", percent: 104.6, resets_at: null }] }), [
      { label: "Session", usedPercent: 100, resetsAt: undefined },
    ]);
  });

  it("sends the token only to the usage endpoint", async () => {
    const { fetchJson, requests } = scriptedFetch(fixture("claude-limits"));
    await claude.fetchWindows("sk-ant-oat01-token", fetchJson);
    assert.deepEqual(requests, [
      {
        url: "https://api.anthropic.com/api/oauth/usage",
        request: {
          method: "GET",
          headers: {
            Authorization: "Bearer sk-ant-oat01-token",
            "anthropic-beta": "oauth-2025-04-20",
            "User-Agent": "claude-code/2.1.0",
          },
        },
      },
    ]);
  });
});

describe("ChatGPT", () => {
  const token = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "account-123" } });

  it("matches the Codex base URL", () => {
    assert.equal(chatgpt.matchesBaseUrl("https://chatgpt.com/backend-api"), true);
    assert.equal(chatgpt.matchesBaseUrl("https://api.openai.com/v1"), false);
  });

  it("needs the account ID in the token before any request", async () => {
    const message = "Couldn't read the ChatGPT account from the login";
    assert.equal(await rejection(chatgpt, jwt({ sub: "user" })), message);
    assert.equal(await rejection(chatgpt, "sk-proj-abc"), message);
    assert.equal(await rejection(chatgpt, "a.!!!.b"), message);
  });

  it("sends the account ID from the token", async () => {
    const { fetchJson, requests } = scriptedFetch(fixture("chatgpt-usage"));
    await chatgpt.fetchWindows(token, fetchJson);
    assert.equal(requests[0]?.url, "https://chatgpt.com/backend-api/wham/usage");
    assert.deepEqual(requests[0]?.request.headers, {
      Authorization: `Bearer ${token}`,
      "ChatGPT-Account-Id": "account-123",
    });
  });

  it("maps five-hour and weekly windows", () => {
    assert.deepEqual(parseChatgptUsage(fixture("chatgpt-usage")), [
      { label: "Session", usedPercent: 91, resetsAt: new Date(1798293480 * 1000) },
      { label: "Week", usedPercent: 35, resetsAt: new Date(1798806200 * 1000) },
    ]);
  });

  it("skips windows of other lengths", () => {
    const body = {
      rate_limit: {
        primary_window: { used_percent: 10, limit_window_seconds: 3600, reset_at: 1798293480 },
        secondary_window: { used_percent: 20, limit_window_seconds: 604800 },
      },
    };
    assert.deepEqual(parseChatgptUsage(body), [{ label: "Week", usedPercent: 20, resetsAt: undefined }]);
  });
});

describe("Google", () => {
  it("matches the Antigravity servers", () => {
    assert.equal(google.matchesBaseUrl("https://cloudcode-pa.googleapis.com"), true);
    assert.equal(google.matchesBaseUrl("https://daily-cloudcode-pa.googleapis.com"), true);
    assert.equal(google.matchesBaseUrl("https://generativelanguage.googleapis.com/v1beta"), false);
  });

  it("rejects cortexkit's vault marker before any request", async () => {
    assert.match(await rejection(google, "antigravity-vault-custody"), /vault/);
  });

  it("reads the project, falling back to the default one", () => {
    assert.equal(parseProjectId(fixture("google-load-code-assist")), "example-project-12345");
    assert.equal(parseProjectId({ cloudaicompanionProject: { id: "object-project" } }), "object-project");
    assert.equal(parseProjectId({ currentTier: {} }), "rising-fact-p41fc");
    assert.equal(parseProjectId({ cloudaicompanionProject: "" }), "rising-fact-p41fc");
  });

  it("shows only the Gemini group", () => {
    assert.deepEqual(parseGoogleQuota(fixture("google-quota-summary")), [
      { label: "Session", usedPercent: 5, resetsAt: new Date("2026-12-21T10:26:18Z") },
      { label: "Week", usedPercent: 7, resetsAt: new Date("2026-12-25T17:21:56Z") },
    ]);
  });

  it("skips disabled buckets and counts a missing remainingFraction as used up", () => {
    const body = {
      groups: [
        {
          buckets: [
            { bucketId: "gemini-5h", remainingFraction: 0.1, disabled: true },
            { bucketId: "gemini-weekly", resetTime: "2026-12-25T17:21:56Z" },
          ],
        },
      ],
    };
    assert.deepEqual(parseGoogleQuota(body), [
      { label: "Week", usedPercent: 100, resetsAt: new Date("2026-12-25T17:21:56Z") },
    ]);
  });

  it("keeps the most used bucket when groups repeat one", () => {
    const body = {
      groups: [
        { buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.8 }] },
        { buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.3 }] },
      ],
    };
    assert.deepEqual(parseGoogleQuota(body), [{ label: "Session", usedPercent: 70, resetsAt: undefined }]);
  });

  it("asks for the quota of the project loadCodeAssist names", async () => {
    const { fetchJson, requests } = scriptedFetch(fixture("google-load-code-assist"), fixture("google-quota-summary"));
    const windows = await google.fetchWindows("ya29.token", fetchJson);
    assert.equal(windows.length, 2);
    assert.deepEqual(
      requests.map(({ url, request }) => [url, request.method, request.body]),
      [
        [
          "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
          "POST",
          { metadata: { ideType: "ANTIGRAVITY" } },
        ],
        [
          "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
          "POST",
          { project: "example-project-12345" },
        ],
      ],
    );
    for (const { request } of requests) {
      assert.equal(request.headers.Authorization, "Bearer ya29.token");
      assert.match(
        request.headers["User-Agent"] ?? "",
        /^antigravity\/cli\/1\.5\.23 \(aidev_client; os_type=\w+; arch=\w+; cl=1035033525; auth_method=consumer\)$/,
      );
    }
  });

  it("retries loadCodeAssist on production after a server error", async () => {
    const { fetchJson, requests } = scriptedFetch(new HttpError(503, undefined), {}, fixture("google-quota-summary"));
    await google.fetchWindows("ya29.token", fetchJson);
    assert.deepEqual(
      requests.map(({ url, request }) => [url, request.body]),
      [
        [
          "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
          { metadata: { ideType: "ANTIGRAVITY" } },
        ],
        ["https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } }],
        [
          "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
          { project: "rising-fact-p41fc" },
        ],
      ],
    );
  });

  it("doesn't retry after a client error", async () => {
    const { fetchJson, requests } = scriptedFetch(new HttpError(403, "Forbidden"));
    await assert.rejects(google.fetchWindows("ya29.token", fetchJson), HttpError);
    assert.equal(requests.length, 1);
  });
});
