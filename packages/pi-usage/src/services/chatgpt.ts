import { asObject, hasHost, TokenRejectedError, type UsageService, type UsageWindow, usageWindow } from "./service.ts";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const WINDOW_LABELS = new Map<number, UsageWindow["label"]>([
  [5 * 60 * 60, "Session"],
  [7 * 24 * 60 * 60, "Week"],
]);

/** ChatGPT subscriptions (Plus, Pro), read from the endpoint behind Codex's /status. */
export const chatgpt: UsageService = {
  name: "ChatGPT",
  matchesBaseUrl: (baseUrl) => hasHost(baseUrl, "chatgpt.com"),
  async fetchWindows(token, fetchJson) {
    const accountId = readAccountId(token);
    if (accountId === undefined) throw new TokenRejectedError("Couldn't read the ChatGPT account from the login");
    const body = await fetchJson(USAGE_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": accountId },
    });
    return parseChatgptUsage(body);
  },
};

/** Returns the windows of a usage response that last five hours or a week, shortest first. */
export function parseChatgptUsage(body: unknown): UsageWindow[] {
  const rateLimit = asObject(asObject(body)?.rate_limit);
  const windows = [asObject(rateLimit?.primary_window), asObject(rateLimit?.secondary_window)].map((entry) => {
    const label = WINDOW_LABELS.get(Number(entry?.limit_window_seconds));
    const resetAt = entry?.reset_at;
    return (
      label &&
      usageWindow(
        label,
        entry?.used_percent,
        typeof resetAt === "number" && Number.isFinite(resetAt) ? new Date(resetAt * 1000) : undefined,
      )
    );
  });
  return windows.filter((window) => window !== undefined);
}

/** Returns the ChatGPT account ID from the access token's JWT claims, or undefined. */
function readAccountId(token: string): string | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const accountId = asObject(asObject(claims)?.["https://api.openai.com/auth"])?.chatgpt_account_id;
  return typeof accountId === "string" && accountId !== "" ? accountId : undefined;
}
