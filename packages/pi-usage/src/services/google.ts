import {
  asObject,
  asObjects,
  type FetchJson,
  HttpError,
  hasHost,
  type JsonRequest,
  parseIsoTime,
  TokenRejectedError,
  type UsageService,
  type UsageWindow,
  usageWindow,
} from "./service.ts";

const DAILY_URL = "https://daily-cloudcode-pa.googleapis.com";
const PRODUCTION_URL = "https://cloudcode-pa.googleapis.com";
/** The project the Antigravity CLI uses when loadCodeAssist names none. */
const DEFAULT_PROJECT = "rising-fact-p41fc";
/** The placeholder token of a cortexkit login kept in its vault. */
const VAULT_MARKER = "antigravity-vault-custody";
const BUCKET_LABELS = new Map<unknown, UsageWindow["label"]>([
  ["gemini-5h", "Session"],
  ["gemini-weekly", "Week"],
]);

/** Google's Antigravity subscriptions, read as the Antigravity CLI does. Only the Gemini limits are shown. */
export const GOOGLE: UsageService = {
  name: "Google",
  matchesBaseUrl: (baseUrl) => hasHost(baseUrl, "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"),
  async fetchWindows(token, fetchJson) {
    if (token === VAULT_MARKER) {
      throw new TokenRejectedError("This login is kept in a vault, which doesn't share its token for usage");
    }
    const headers = { Authorization: `Bearer ${token}`, "User-Agent": antigravityUserAgent() };
    const project = parseProjectId(await loadCodeAssist(headers, fetchJson));
    const body = await fetchJson(`${DAILY_URL}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers,
      body: { project },
    });
    return parseGoogleQuota(body);
  },
};

/** Returns the project of a loadCodeAssist response, or the CLI's default one. */
export function parseProjectId(body: unknown): string {
  const project = asObject(body)?.cloudaicompanionProject;
  const id = typeof project === "string" ? project : asObject(project)?.id;
  return typeof id === "string" && id !== "" ? id : DEFAULT_PROJECT;
}

/**
 * Returns the Gemini five-hour and weekly windows of a quota summary.
 *
 * Skips disabled buckets, whose numbers may be stale. A bucket without
 * `remainingFraction` has nothing left. When several groups list a bucket,
 * the most used one counts.
 */
export function parseGoogleQuota(body: unknown): UsageWindow[] {
  const windows = new Map<UsageWindow["label"], UsageWindow>();
  for (const group of asObjects(asObject(body)?.groups)) {
    for (const bucket of asObjects(group.buckets)) {
      const label = BUCKET_LABELS.get(bucket.bucketId);
      if (!label || bucket.disabled === true) continue;
      const remaining = typeof bucket.remainingFraction === "number" ? bucket.remainingFraction : 0;
      const window = usageWindow(label, (1 - remaining) * 100, parseIsoTime(bucket.resetTime));
      const previous = windows.get(label);
      if (window && (!previous || window.usedPercent > previous.usedPercent)) windows.set(label, window);
    }
  }
  return [windows.get("Session"), windows.get("Week")].filter((window) => window !== undefined);
}

/** Calls loadCodeAssist on the daily server, then on production if the daily one fails. */
async function loadCodeAssist(headers: Record<string, string>, fetchJson: FetchJson): Promise<unknown> {
  const request: JsonRequest = { method: "POST", headers, body: { metadata: { ideType: "ANTIGRAVITY" } } };
  try {
    return await fetchJson(`${DAILY_URL}/v1internal:loadCodeAssist`, request);
  } catch (error) {
    if (!(error instanceof HttpError && error.status >= 500)) throw error;
  }
  return fetchJson(`${PRODUCTION_URL}/v1internal:loadCodeAssist`, request);
}

/** Returns the User-Agent of the Antigravity CLI version cortexkit's login imitates. */
function antigravityUserAgent(): string {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  return `antigravity/cli/1.5.23 (aidev_client; os_type=${os}; arch=${arch}; cl=1035033525; auth_method=consumer)`;
}
