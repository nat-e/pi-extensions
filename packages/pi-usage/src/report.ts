import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { asObject, type FetchJson, HttpError, TokenRejectedError, type UsageWindow } from "./services/service.ts";
import type { UsageTarget } from "./targets.ts";

/** The state of one target's section in the overlay. */
export type UsageReport =
  | { status: "loading" }
  /** The windows, Session before Week. */
  | { status: "ok"; windows: UsageWindow[] }
  /** A one-line explanation. */
  | { status: "error"; message: string };

/** The Pi and network functions a report uses, replaced in tests. */
export interface ReportDeps {
  getProviderAuth: ModelRegistry["getProviderAuth"];
  fetch: typeof fetch;
}

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_LENGTH = 100;

/**
 * Reads a target's login and its limits. Never throws: every failure becomes a
 * one-line message, which never contains the token.
 */
export async function loadReport(target: UsageTarget, deps: ReportDeps, signal: AbortSignal): Promise<UsageReport> {
  const { service, piProvider } = target;
  const loginExpired: UsageReport = { status: "error", message: loginExpiredMessage(piProvider) };

  // Resolving the login renews an expired token, which throws when renewal fails.
  let token: string | undefined;
  try {
    token = (await deps.getProviderAuth(piProvider))?.auth.apiKey;
  } catch {
    return loginExpired;
  }
  if (!token) return loginExpired;

  let windows: UsageWindow[];
  try {
    windows = await service.fetchWindows(token, guardedFetchJson(deps.fetch, signal));
  } catch (error) {
    // Scrubbing before shortening, so no part of the token survives.
    const message = describeFailure(error, target).replaceAll(token, "…");
    return {
      status: "error",
      message: message.length > MAX_MESSAGE_LENGTH ? `${message.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : message,
    };
  }
  if (windows.length === 0) return { status: "error", message: `Unexpected response from ${service.name}` };
  return { status: "ok", windows: windows.toSorted((a, b) => labelOrder(a) - labelOrder(b)) };
}

/** A server that didn't answer: a network error or a timeout. */
class UnreachableError extends Error {
  constructor(host: string) {
    super(`Couldn't reach ${host}`);
    this.name = "UnreachableError";
  }
}

/**
 * Returns a FetchJson that sends JSON with a timeout, cancels with `signal`, and
 * refuses redirects, so a token only goes to the URL its service chose.
 */
function guardedFetchJson(fetchFunction: typeof fetch, signal: AbortSignal): FetchJson {
  return async (url, { method, headers, body }) => {
    const host = new URL(url).host;
    let response: Response;
    let text: string;
    try {
      response = await fetchFunction(url, {
        method,
        headers: {
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      text = await response.text();
    } catch {
      throw new UnreachableError(host);
    }
    if (!response.ok) throw new HttpError(response.status, errorDetail(text));
    return JSON.parse(text);
  };
}

/** Returns an error body's `error.message` or `detail` on one line, or undefined. */
function errorDetail(text: string): string | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  const fields = asObject(body);
  const detail = [asObject(fields?.error)?.message, fields?.detail].find(
    (value) => typeof value === "string" && value.trim() !== "",
  );
  return typeof detail === "string" ? replaceControlCharacters(detail).replace(/\s+/g, " ").trim() : undefined;
}

function loginExpiredMessage(piProvider: string): string {
  return `Login expired: run /login ${piProvider}`;
}

function describeFailure(error: unknown, { service, piProvider }: UsageTarget): string {
  if (error instanceof TokenRejectedError || error instanceof UnreachableError) return error.message;
  if (error instanceof HttpError) {
    if (error.status === 401) return loginExpiredMessage(piProvider);
    if (error.status === 403) return error.detail ?? "Access denied (403)";
    if (error.status === 429) return "Rate-limited, try again in a minute";
    return `${service.name} answered with an error (${error.status})`;
  }
  // Invalid JSON, or a response the parser didn't expect.
  return `Unexpected response from ${service.name}`;
}

function labelOrder(window: UsageWindow): number {
  return window.label === "Session" ? 0 : 1;
}
