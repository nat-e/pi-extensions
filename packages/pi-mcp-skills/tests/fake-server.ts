import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { JSON_RPC_ERROR_CODES, LATEST_PROTOCOL_VERSION, STATELESS_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";

/** An entry of `skills/list`. Loosely typed, as tests make invalid ones. */
export interface Entry {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: unknown;
}

/** A skill as a server has it. */
export interface FakeSkill {
  entry: Entry;
  /** The content of its files, by URI. */
  files: Record<string, string | Buffer>;
}

/** The parts of a skill, which all have a default. */
export interface SkillOptions {
  description?: string;
  /** Instructions in the SKILL.md. */
  body?: string;
  /** More frontmatter, as JSON values. */
  frontmatter?: Record<string, unknown>;
  /** Supporting files by path, as it is in the URI. */
  files?: Record<string, string | Buffer>;
  /** What comes before the name in the URI, such as `acme/billing/`. */
  prefix?: string;
}

/** Makes a valid skill. */
export function makeSkill(name: string, options: SkillOptions = {}): FakeSkill {
  const { description = `Does ${name}.`, body = `# ${name}`, prefix = "" } = options;
  const frontmatter = { name, description, ...options.frontmatter };
  const lines = Object.entries(frontmatter).map(([field, value]) => `${field}: ${JSON.stringify(value)}`);
  const root = `skill://${prefix}${name}`;
  const files: FakeSkill["files"] = { [`${root}/SKILL.md`]: `---\n${lines.join("\n")}\n---\n\n${body}\n` };
  for (const [path, content] of Object.entries(options.files ?? {})) files[`${root}/${path}`] = content;
  return { entry: { uri: `${root}/SKILL.md`, frontmatter, resources: describeFiles(files) }, files };
}

/** Returns the `resources` of an entry. */
function describeFiles(files: FakeSkill["files"]): Array<{ uri: string; digest: string; size: number }> {
  return Object.entries(files).map(([uri, content]) => ({
    uri,
    digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
    size: Buffer.byteLength(content),
  }));
}

/** A request, or a notification if it has no ID. */
export interface Message {
  id?: number;
  method: string;
  params?: { uri?: string; cursor?: string };
}

type Reply = { result: unknown } | { error: { code: number; message: string } };

/** The answers of an MCP server with skills, without a transport. */
export class FakeMcp {
  /** What `skills/list` and `skills/get` answer with, and the files. */
  skills: FakeSkill[];
  /** Entries that only `skills/get` answers with, by URI. Those of `skills` if missing. */
  readonly refreshed = new Map<string, Entry>();
  /** Whether the server declares the skills extension. */
  declaresSkills = true;
  /** Whether it has the skills only on the newer version of MCP, and refuses to list them on the older one. */
  onlyOnNewVersion = false;
  /** Whether it refuses the older version altogether. */
  refusesOldVersion = false;
  pageSize = Number.POSITIVE_INFINITY;
  /** Every request so far: the method, and the URI if there is one. */
  readonly requests: string[] = [];
  /** The methods that get no answer. */
  readonly silent = new Set<string>();
  private isOldVersion = false;

  constructor(skills: FakeSkill[] = []) {
    this.skills = skills;
  }

  /** Returns the requests for a method. */
  count(method: string): number {
    return this.requests.filter((request) => request.split(" ")[0] === method).length;
  }

  /** Returns the answer to a message, or undefined if it gets none. */
  answer({ method, params = {} }: Message): Reply | undefined {
    this.requests.push(params.uri === undefined ? method : `${method} ${params.uri}`);
    if (this.silent.has(method)) return undefined;
    const capabilities = {
      resources: {},
      ...(this.declaresSkills ? { extensions: { "io.modelcontextprotocol/skills": {} } } : {}),
    };
    const unknownMethod = { error: { code: JSON_RPC_ERROR_CODES.methodNotFound, message: "Method not found" } };
    switch (method) {
      case "initialize":
        if (this.refusesOldVersion) return { error: { code: -32022, message: "Unsupported protocol version" } };
        this.isOldVersion = true;
        return {
          result: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities,
            serverInfo: { name: "fake", version: "1" },
          },
        };
      case "server/discover":
        if (!this.refusesOldVersion && !this.onlyOnNewVersion) return unknownMethod;
        this.isOldVersion = false;
        return {
          result: {
            resultType: "complete",
            supportedVersions: [STATELESS_PROTOCOL_VERSION],
            capabilities,
            ttlMs: 0,
            cacheScope: "private",
          },
        };
      case "skills/list": {
        if (this.onlyOnNewVersion && this.isOldVersion) return unknownMethod;
        const start = Number(params.cursor ?? 0);
        const end = start + this.pageSize;
        const skills = this.skills.slice(start, end).map(({ entry }) => entry);
        return { result: { skills, ...(end < this.skills.length ? { nextCursor: String(end) } : {}) } };
      }
      case "skills/get": {
        const uri = params.uri ?? "";
        const skill = this.refreshed.get(uri) ?? this.skills.find(({ entry }) => entry.uri === uri)?.entry;
        return skill
          ? { result: { skill } }
          : { error: { code: JSON_RPC_ERROR_CODES.invalidParams, message: "No such skill" } };
      }
      case "resources/read": {
        const uri = params.uri ?? "";
        const content = this.skills.map(({ files }) => files[uri]).find((file) => file !== undefined);
        if (content === undefined)
          return { error: { code: JSON_RPC_ERROR_CODES.invalidParams, message: "No such resource" } };
        // Like servers whose language writes missing fields as null.
        const body = typeof content === "string" ? { text: content } : { text: null, blob: content.toString("base64") };
        return { result: { contents: [{ uri, ...body }] } };
      }
      default:
        return unknownMethod;
    }
  }
}

/** The same server over Streamable HTTP. */
export class FakeHttpServer extends FakeMcp {
  /** The access token that requests need, if any. */
  token?: string;
  /** The headers of every request so far. */
  readonly headers: Array<IncomingMessage["headers"]> = [];
  /** Answers a request in another way, if it returns true. */
  intercept: (request: IncomingMessage, response: ServerResponse) => boolean = () => false;
  /** The sessions that are open now. */
  readonly sessions = new Set<string>();
  private readonly server: Server;

  constructor(skills: FakeSkill[] = []) {
    super(skills);
    this.server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => this.handle(request, response, body));
    });
  }

  static async start(skills: FakeSkill[] = []): Promise<FakeHttpServer> {
    const fake = new FakeHttpServer(skills);
    await new Promise<void>((resolve) => {
      fake.server.listen(0, "127.0.0.1", resolve);
    });
    // A test that fails must not keep the process running.
    fake.server.unref();
    return fake;
  }

  get origin(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  get url(): string {
    return `${this.origin}/mcp`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => {
      this.server.close(resolve);
    });
  }

  private handle(request: IncomingMessage, response: ServerResponse, body: string): void {
    this.headers.push(request.headers);
    if (this.intercept(request, response)) return;
    if (this.token !== undefined && request.headers.authorization !== `Bearer ${this.token}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === "DELETE") {
      this.sessions.delete(String(request.headers["mcp-session-id"]));
      response.writeHead(200).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = JSON.parse(body) as Message;
    const reply = this.answer(message);
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    if (!reply) return;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (message.method === "initialize" && "result" in reply) {
      const session = randomUUID();
      this.sessions.add(session);
      headers["mcp-session-id"] = session;
    }
    response.writeHead(200, headers).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }));
  }
}
