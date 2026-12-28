import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type BlobResourceContents,
  JSON_RPC_ERROR_CODES,
  McpAuthRequiredError,
  McpClient,
  McpError,
  type McpFetch,
  McpInitializeRejectedError,
  type McpProtocolMode,
  McpTimeoutError,
  type McpTransport,
  STATELESS_PROTOCOL_VERSION,
  StdioTransport,
  StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import packageJson from "../package.json" with { type: "json" };
import { untilAborted } from "./abort.ts";
import { MAX_SKILL_BYTES } from "./entry.ts";
import { MismatchError, SkillError } from "./errors.ts";
import { expandHome } from "./paths.ts";
import { findSavedToken } from "./saved-token.ts";
import { type HttpServer, resolveValues, type Server, type StdioServer } from "./servers.ts";
import { isRecord } from "./values.ts";

const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const DEFAULT_TIMEOUT_SECONDS = 60;
// Enough for the largest file of a skill as Base64, or as JSON text with escapes.
const MAX_MESSAGE_BYTES = 2 * MAX_SKILL_BYTES;
const MAX_LIST_PAGES = 100;
const MAX_REDIRECTS = 5;
const SIGN_IN = "Sign in with /mcp, then run /reload";
const EXPIRED = `its sign-in has expired. ${SIGN_IN}`;

/** The parts of Pi that a connection to a server needs. */
export interface PiEnvironment {
  agentDir: string;
  cwd: string;
  /** Returns the credential of a provider the user signed in to with `/login`. */
  providerToken: (provider: string) => Promise<string | undefined>;
}

/** The skills side of an open connection. */
export class SkillConnection {
  private readonly client: McpClient;
  private readonly signal: AbortSignal;

  constructor(client: McpClient, signal: AbortSignal) {
    this.client = client;
    this.signal = signal;
  }

  /** Whether the server declares the skills extension. */
  get hasSkills(): boolean {
    const extensions: unknown = this.client.serverCapabilities?.extensions;
    return isRecord(extensions) && isRecord(extensions[SKILLS_EXTENSION]);
  }

  /** Yields the entries as the server sent them, unchecked, page by page, and whether there are more. */
  async *list(): AsyncGenerator<{ skills: unknown[]; hasMore: boolean }> {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { skills, nextCursor } = await this.listPage(cursor === undefined ? {} : { cursor });
      if (!Array.isArray(skills)) throw new SkillError("the server sent an invalid list of skills");
      const hasMore = typeof nextCursor === "string" && nextCursor !== "" && nextCursor !== cursor;
      yield { skills, hasMore };
      if (!hasMore) return;
      cursor = nextCursor;
    }
  }

  private async listPage(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      return await this.request("skills/list", params);
    } catch (error) {
      // Some servers declare the extension on the older version too, but only answer on the newer one.
      const isRefused = error instanceof McpError && error.code === JSON_RPC_ERROR_CODES.methodNotFound;
      if (!isRefused || this.client.protocolVersion === STATELESS_PROTOCOL_VERSION) throw error;
      throw new SkillError(
        `it only lists them on a newer version of MCP. Set "protocol": "${STATELESS_PROTOCOL_VERSION}" for it in mcp.json, then run /reload`,
      );
    }
  }

  /** Returns the current entry of a skill as the server sent it, unchecked. */
  async get(uri: string): Promise<unknown> {
    try {
      return (await this.request("skills/get", { uri })).skill;
    } catch (error) {
      if (isUnknownUri(error)) throw new SkillError("the server no longer has it");
      throw error;
    }
  }

  /** Returns the bytes of a file, unchecked. */
  async read(uri: string): Promise<Buffer> {
    try {
      const { contents } = await this.client.readResource(uri, { signal: this.signal });
      const [content] = contents;
      if (!content) throw new MismatchError("the server sent no content for one of its files");
      // Some servers send both fields, with null for the one that the file doesn't have.
      const isText = "text" in content && typeof content.text === "string";
      return isText ? Buffer.from(content.text) : Buffer.from((content as BlobResourceContents).blob, "base64");
    } catch (error) {
      if (isUnknownUri(error)) throw new MismatchError("the server no longer has one of its files");
      throw error;
    }
  }

  private async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await this.client.request<unknown>(method, params, { signal: this.signal });
    if (!isRecord(result)) throw new SkillError("the server sent an invalid answer");
    return result;
  }
}

function isUnknownUri(error: unknown): boolean {
  // -32002 is what older servers answer for an unknown resource.
  return error instanceof McpError && (error.code === JSON_RPC_ERROR_CODES.invalidParams || error.code === -32002);
}

/** A source of connections to servers, next to those of Pi, which doesn't share its own. */
export class Connector {
  private readonly pi: PiEnvironment;
  /** Connections that are closing in the background. */
  private readonly closing = new Set<Promise<void>>();

  constructor(pi: PiEnvironment) {
    this.pi = pi;
  }

  /**
   * Connects to a server for the time of a task. Aborting `signal` ends both. The connection closes in the background,
   * as a local server can take seconds to exit.
   *
   * @throws {SkillError} If the server needs a sign-in, or one that Pi hasn't renewed in time.
   */
  async use<T>(server: Server, signal: AbortSignal, task: (connection: SkillConnection) => Promise<T>): Promise<T> {
    if (server.kind === "stdio") return this.useStdio(server, signal, task);
    if (server.provider !== undefined || hasAuthorization(server)) {
      return this.run(server, signal, await this.httpTransport(server, signal), task);
    }

    const { name, config } = server;
    const tokenOptions = { agentDir: this.pi.agentDir, name, url: config.url, signal };
    const saved = await findSavedToken(tokenOptions);
    if (saved.kind === "stale") throw new SkillError(EXPIRED);
    const token = saved.kind === "valid" ? saved.token : undefined;
    try {
      return await this.run(server, signal, await this.httpTransport(server, signal, token), task);
    } catch (error) {
      if (!(error instanceof McpAuthRequiredError)) throw error;
      if (saved.kind === "unknown") throw new SkillError("the sign-in that Pi saved for it can't be read");
      if (token === undefined) throw new SkillError(`it needs a sign-in. ${SIGN_IN}`);
    }

    const renewed = await findSavedToken(tokenOptions, token);
    if (renewed.kind !== "valid") throw new SkillError(EXPIRED);
    return this.run(server, signal, await this.httpTransport(server, signal, renewed.token), task);
  }

  /** Waits until every connection has closed. */
  async settle(): Promise<void> {
    await Promise.all(this.closing);
  }

  private async useStdio<T>(
    server: StdioServer,
    signal: AbortSignal,
    task: (connection: SkillConnection) => Promise<T>,
  ): Promise<T> {
    const { command, args, cwd = ".", env, protocol } = server.config;
    const options = {
      command: expandHome(command),
      args: args?.map((arg) => expandHome(arg)),
      cwd: resolve(this.pi.cwd, expandHome(cwd)),
      env: await resolveValues(env, signal),
      stderr: "pipe" as const,
      maxMessageBytes: MAX_MESSAGE_BYTES,
    };
    try {
      return await this.run(server, signal, new StdioTransport(options), task);
    } catch (error) {
      // Like Pi: a server that only speaks the newer version may exit after it rejects the older one.
      const canRestart =
        protocol === undefined &&
        error instanceof McpInitializeRejectedError &&
        !(error.discoverError instanceof McpTimeoutError);
      if (!canRestart) throw error;
      return this.run(server, signal, new StdioTransport(options), task, STATELESS_PROTOCOL_VERSION);
    }
  }

  private async httpTransport(
    { config, provider }: HttpServer,
    signal: AbortSignal,
    savedToken?: string,
  ): Promise<McpTransport> {
    const token = provider === undefined ? savedToken : await untilAborted(signal, this.pi.providerToken(provider));
    return new StreamableHttpTransport({
      url: config.url,
      headers: await resolveValues(config.headers, signal),
      // Has no `onUnauthorized`, so a rejected token fails the request instead of starting a renewal.
      authProvider: token === undefined ? undefined : { token: async () => token },
      fetch: fetchSameOrigin,
      openGetStream: false,
      maxMessageBytes: MAX_MESSAGE_BYTES,
    });
  }

  private async run<T>(
    { config }: Server,
    signal: AbortSignal,
    transport: McpTransport,
    task: (connection: SkillConnection) => Promise<T>,
    protocol: McpProtocolMode = config.protocol ?? "auto",
  ): Promise<T> {
    const { cwd } = this.pi;
    const client = new McpClient({
      name: packageJson.name,
      version: packageJson.version,
      protocol,
      capabilities: { extensions: { [SKILLS_EXTENSION]: {} } },
      requestTimeoutMs: (config.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
      roots: [{ uri: pathToFileURL(cwd).href, name: basename(cwd) }],
    });
    // Closing is the only way to stop a client that is still connecting.
    const close = () => {
      this.close(client);
    };
    signal.throwIfAborted();
    signal.addEventListener("abort", close, { once: true });
    try {
      await client.connect(transport);
      return await task(new SkillConnection(client, signal));
    } finally {
      signal.removeEventListener("abort", close);
      close();
    }
  }

  private close(client: McpClient): void {
    const closed = client
      .close()
      .catch(() => undefined)
      .finally(() => {
        this.closing.delete(closed);
      });
    this.closing.add(closed);
  }
}

function hasAuthorization({ config }: HttpServer): boolean {
  return Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === "authorization");
}

/** Fetches like `fetch`, but follows a redirect only within the same origin, as headers can hold credentials. */
const fetchSameOrigin: McpFetch = async (input, init) => {
  let url = new URL(input);
  for (let count = 0; count <= MAX_REDIRECTS; count++) {
    const response = await fetch(url, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || location === null) return response;
    await response.body?.cancel();
    const target = URL.parse(location, url);
    // The other statuses turn a POST into a GET.
    const keepsMethod = response.status === 307 || response.status === 308;
    if (target?.origin !== url.origin || !keepsMethod) {
      throw new SkillError("the server redirects to another address");
    }
    url = target;
  }
  throw new SkillError("the server redirects too often");
};
