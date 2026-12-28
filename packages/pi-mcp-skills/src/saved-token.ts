import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { errorCode, isRecord } from "./values.ts";

/**
 * The state of the access token that Pi saved for a server:
 * - "valid": an access token that can be sent.
 * - "stale": one that Pi has yet to renew, or to move from the format of older versions.
 * - "none": nothing, as the user hasn't signed in or the server needs no sign-in.
 * - "unknown": something that isn't in the format this code knows.
 */
export type SavedToken = { kind: "valid"; token: string } | { kind: "stale" | "none" | "unknown" };

/** The time an access token must still be valid for. */
const MIN_VALIDITY_MS = 5_000;
/** The time Pi gets to renew a token. */
const RENEWAL_TIMEOUT_MS = 3_000;
const POLL_INTERVAL_MS = 100;
const MAX_READS = 5;
const HEADER_VALUE = /^[\x21-\x7e]+$/;

interface SavedTokenOptions {
  /** Pi's own folder. */
  agentDir: string;
  /** The server's name and URL, which a token is saved for. */
  name: string;
  url: string;
  signal: AbortSignal;
}

/**
 * Finds the access token that Pi saved for a server. Waits a few seconds if Pi has yet to renew it, and then returns a
 * "stale" one. Pi doesn't document its file for extensions, so this never writes to it and expects any content.
 *
 * @param rejected A token that the server didn't accept, which counts as stale.
 */
export async function findSavedToken(options: SavedTokenOptions, rejected?: string): Promise<SavedToken> {
  const deadline = Date.now() + RENEWAL_TIMEOUT_MS;
  while (true) {
    const saved = await readSavedToken(options);
    const isStale = saved.kind === "stale" || (saved.kind === "valid" && saved.token === rejected);
    if (!isStale) return saved;
    if (Date.now() >= deadline) return { kind: "stale" };
    await sleep(POLL_INTERVAL_MS, undefined, { signal: options.signal });
  }
}

async function readSavedToken({ agentDir, name, url, signal }: SavedTokenOptions): Promise<SavedToken> {
  let states: unknown;
  try {
    states = await readJson(join(agentDir, "mcp-auth.json"), signal);
  } catch (error) {
    return { kind: errorCode(error) === "ENOENT" ? "none" : "unknown" };
  }
  if (!isRecord(states)) return { kind: "unknown" };

  const { href } = new URL(url);
  const key = `${mcpNamespace(name)}|${href}`;
  if (!Object.hasOwn(states, key)) {
    // Older versions saved a token by URL alone, which doesn't tell the server it's for. Pi moves it when it connects.
    return { kind: Object.hasOwn(states, href) ? "stale" : "none" };
  }
  return parseState(states[key], href);
}

/** Reads a file that Pi may be writing right now. It doesn't do that in one step, so the file can be cut. */
async function readJson(path: string, signal: AbortSignal): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const text = await readFile(path, "utf8");
    try {
      return JSON.parse(text);
    } catch (error) {
      if (attempt === MAX_READS) throw error;
      await sleep(POLL_INTERVAL_MS, undefined, { signal });
    }
  }
}

function parseState(state: unknown, href: string): SavedToken {
  if (!isRecord(state)) return { kind: "unknown" };
  const { serverUrl, tokens, tokensExpireAt } = state;
  if (serverUrl !== undefined && (typeof serverUrl !== "string" || URL.parse(serverUrl)?.href !== href)) {
    return { kind: "unknown" };
  }
  // A sign-in that has started but not finished
  if (tokens === undefined) return { kind: "none" };
  if (!isRecord(tokens)) return { kind: "unknown" };
  const { access_token: token, token_type: type = "bearer" } = tokens;
  const isBearerToken =
    typeof token === "string" &&
    HEADER_VALUE.test(token) &&
    typeof type === "string" &&
    type.toLowerCase() === "bearer";
  if (!isBearerToken) return { kind: "unknown" };
  if (tokensExpireAt === undefined) return { kind: "valid", token };
  if (typeof tokensExpireAt !== "number") return { kind: "unknown" };
  return tokensExpireAt - MIN_VALIDITY_MS > Date.now() ? { kind: "valid", token } : { kind: "stale" };
}
