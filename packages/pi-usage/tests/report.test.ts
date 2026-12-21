import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { loadReport, type UsageReport } from "../src/report.ts";
import { TokenRejectedError, type UsageService } from "../src/services/service.ts";
import type { UsageTarget } from "../src/targets.ts";

const TOKEN = "secret-token-1234567890";

/** A service that reads `{session, week}` percentages from one GET request. */
const SERVICE: UsageService = {
  name: "Claude",
  matchesBaseUrl: () => true,
  async fetchWindows(token, fetchJson) {
    if (token.startsWith("api-key")) throw new TokenRejectedError(`Signed in with an API key: ${token}`);
    const body = (await fetchJson("https://usage.example.com/usage", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    })) as { session?: number; week?: number };
    return [
      ...(body.week === undefined ? [] : [{ label: "Week" as const, usedPercent: body.week, resetsAt: undefined }]),
      ...(body.session === undefined
        ? []
        : [{ label: "Session" as const, usedPercent: body.session, resetsAt: undefined }]),
    ];
  },
};
const TARGET: UsageTarget = { service: SERVICE, piProvider: "anthropic-2", title: "Claude" };

/** The login and network a report reads. */
interface ReportDeps {
  registry: Pick<ModelRegistry, "getProviderAuth">;
  fetch: typeof fetch;
}

/** Returns deps whose login resolves to `token`, or to none when null, and whose fetch answers with `respond`. */
function fakeDeps(respond: typeof fetch, token: string | null = TOKEN): ReportDeps {
  return {
    registry: { getProviderAuth: async () => (token === null ? undefined : { auth: { apiKey: token } }) },
    fetch: respond,
  };
}

function answer(status: number, body: string): typeof fetch {
  return async () => new Response(body, { status });
}

function load(deps: ReportDeps, signal = new AbortController().signal): Promise<UsageReport> {
  return loadReport(TARGET, deps.registry, signal, deps.fetch);
}

const LOGIN_EXPIRED: UsageReport = { status: "error", message: "Login expired: run /login anthropic-2" };

describe("loadReport", () => {
  it("returns the windows, Session first", async () => {
    assert.deepEqual(await load(fakeDeps(answer(200, JSON.stringify({ week: 21, session: 48 })))), {
      status: "ok",
      windows: [
        { label: "Session", usedPercent: 48, resetsAt: undefined },
        { label: "Week", usedPercent: 21, resetsAt: undefined },
      ],
    });
  });

  it("sends JSON with a timeout and no redirects", async () => {
    let seen: RequestInit | undefined;
    const deps = fakeDeps(async (_url, init) => {
      seen = init;
      return new Response("{}");
    });
    await load(deps);
    assert.equal(seen?.redirect, "error");
    assert.equal(seen?.method, "GET");
    assert.ok(seen?.signal instanceof AbortSignal);
    assert.deepEqual(seen?.headers, { Accept: "application/json", Authorization: `Bearer ${TOKEN}` });
  });

  it("aborts pending requests when the signal aborts", async () => {
    const closed = new AbortController();
    const deps = fakeDeps(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          });
          closed.abort();
        }),
    );
    assert.deepEqual(await load(deps, closed.signal), { status: "error", message: "Couldn't reach usage.example.com" });
  });

  describe("failures", () => {
    const cases: Array<[string, ReportDeps, string]> = [
      ["no login", fakeDeps(answer(200, "{}"), null), LOGIN_EXPIRED.message],
      [
        "a login that fails to renew",
        {
          registry: {
            getProviderAuth: async () => {
              throw new Error(`refresh failed for ${TOKEN}`);
            },
          },
          fetch: answer(200, "{}"),
        },
        LOGIN_EXPIRED.message,
      ],
      [
        "a login without a token",
        { registry: { getProviderAuth: async () => ({ auth: {} }) }, fetch: answer(200, "{}") },
        LOGIN_EXPIRED.message,
      ],
      ["a rejected token", fakeDeps(answer(200, "{}"), "api-key-123"), "Signed in with an API key: …"],
      ["HTTP 401", fakeDeps(answer(401, `{"error":{"message":"bad token ${TOKEN}"}}`)), LOGIN_EXPIRED.message],
      [
        "HTTP 403 with error.message",
        fakeDeps(answer(403, `{"error":{"message":"Token ${TOKEN} lacks\\nthe user:profile scope"}}`)),
        "Token … lacks the user:profile scope",
      ],
      ["HTTP 403 with detail", fakeDeps(answer(403, '{"detail":"Not allowed"}')), "Not allowed"],
      ["HTTP 403 without JSON", fakeDeps(answer(403, "<html>Forbidden</html>")), "Access denied (403)"],
      ["HTTP 429", fakeDeps(answer(429, "{}")), "Rate-limited, try again in a minute"],
      ["HTTP 500", fakeDeps(answer(500, "{}")), "Claude answered with an error (500)"],
      [
        "a network error",
        fakeDeps(async () => {
          throw new TypeError("fetch failed");
        }),
        "Couldn't reach usage.example.com",
      ],
      [
        "a timeout",
        fakeDeps(async () => {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        }),
        "Couldn't reach usage.example.com",
      ],
      ["invalid JSON", fakeDeps(answer(200, "<html>")), "Unexpected response from Claude"],
      ["no known windows", fakeDeps(answer(200, '{"other":1}')), "Unexpected response from Claude"],
    ];

    for (const [cause, deps, message] of cases) {
      it(`explains ${cause} without the token`, async () => {
        const report = await load(deps);
        assert.deepEqual(report, { status: "error", message });
        assert.ok(!message.includes(TOKEN));
      });
    }

    it("shortens a long 403 explanation to one line", async () => {
      const report = await load(
        fakeDeps(answer(403, JSON.stringify({ detail: `${"word ".repeat(50)}\n\x1b[31mend` }))),
      );
      assert.equal(report.status, "error");
      if (report.status !== "error") return;
      assert.ok(report.message.length <= 100);
      assert.ok(report.message.endsWith("…"));
      assert.ok(!report.message.includes("\n") && !report.message.includes("\x1b"));
    });
  });
});
