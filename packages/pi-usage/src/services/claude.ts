import {
  asObject,
  asObjects,
  hasHost,
  parseIsoTime,
  TokenRejectedError,
  type UsageService,
  type UsageWindow,
  usageWindow,
} from "./service.ts";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

/** Claude subscriptions (Pro, Max), read from the endpoint behind Claude Code's /usage. */
export const claude: UsageService = {
  name: "Claude",
  matchesBaseUrl: (baseUrl) => hasHost(baseUrl, "api.anthropic.com"),
  async fetchWindows(token, fetchJson) {
    if (!token.startsWith("sk-ant-oat")) {
      throw new TokenRejectedError("Signed in with an API key, which has no subscription limits");
    }
    const body = await fetchJson(USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code/2.1.0",
      },
    });
    return parseClaudeUsage(body);
  },
};

/**
 * Returns the session and weekly windows of a usage response.
 *
 * Reads each from the `limits` list, else from the older top-level
 * `five_hour` and `seven_day` fields, which are null until a window starts.
 */
export function parseClaudeUsage(body: unknown): UsageWindow[] {
  const response = asObject(body);
  const limits = asObjects(response?.limits);
  const limit = (kind: string) => limits.find((entry) => entry.kind === kind);
  return [
    readWindow("Session", limit("session"), "percent") ??
      readWindow("Session", asObject(response?.five_hour), "utilization"),
    readWindow("Week", limit("weekly_all"), "percent") ??
      readWindow("Week", asObject(response?.seven_day), "utilization"),
  ].filter((window) => window !== undefined);
}

function readWindow(
  label: UsageWindow["label"],
  entry: Record<string, unknown> | undefined,
  percentKey: "percent" | "utilization",
): UsageWindow | undefined {
  return entry && usageWindow(label, entry[percentKey], parseIsoTime(entry.resets_at));
}
