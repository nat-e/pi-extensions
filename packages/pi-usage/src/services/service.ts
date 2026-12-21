/** A subscription limit, as the overlay shows it. */
export interface UsageWindow {
  label: "Session" | "Week";
  /** The share of the limit used, rounded and clamped to 0–100. */
  usedPercent: number;
  /** When the limit resets; undefined while the window hasn't started. */
  resetsAt: Date | undefined;
}

/** A JSON request to a usage endpoint. */
export interface JsonRequest {
  method: "GET" | "POST";
  headers: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
}

/**
 * Sends one JSON request and returns the parsed response body.
 *
 * Throws HttpError for an error status, and other errors when the server can't
 * be reached or doesn't answer with JSON.
 */
export type FetchJson = (url: string, request: JsonRequest) => Promise<unknown>;

/** A subscription service whose limits /usage can read. */
export interface UsageService {
  name: string;
  /** Whether a model's base URL points at this service. */
  matchesBaseUrl(baseUrl: string): boolean;
  /**
   * Requests the limits; returns no windows when the response has none it knows.
   *
   * Throws TokenRejectedError, before any request, for a token that can't read
   * usage, such as an API key.
   */
  fetchWindows(token: string, fetchJson: FetchJson): Promise<UsageWindow[]>;
}

/** An error status from a usage endpoint. */
export class HttpError extends Error {
  readonly status: number;
  /** The server's one-line explanation, if it gave one. */
  readonly detail: string | undefined;

  constructor(status: number, detail: string | undefined) {
    super(`HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "HttpError";
    this.status = status;
    this.detail = detail;
  }
}

/** A token that can't read usage; the message says why. */
export class TokenRejectedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "TokenRejectedError";
  }
}

/** Returns whether a URL's host is one of `hosts`. */
export function hasHost(url: string, ...hosts: string[]): boolean {
  return URL.canParse(url) && hosts.includes(new URL(url).hostname);
}

/** Returns a value as a plain object, or undefined. */
export function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Returns a value as an array of plain objects, dropping other items. */
export function asObjects(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asObject(item)).filter((item) => item !== undefined);
}

/** Builds a window, or returns undefined when `usedPercent` isn't a number. */
export function usageWindow(
  label: UsageWindow["label"],
  usedPercent: unknown,
  resetsAt: Date | undefined,
): UsageWindow | undefined {
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return undefined;
  return { label, usedPercent: Math.round(Math.min(100, Math.max(0, usedPercent))), resetsAt };
}

/** Parses an ISO 8601 time, or returns undefined. */
export function parseIsoTime(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? undefined : time;
}
