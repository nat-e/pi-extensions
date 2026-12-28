import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { type ExtensionAPI, type ExtensionContext, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import type { ServerSources } from "../src/servers.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

/** The folders of a test, which are new for each. */
export interface Folders {
  /** Pi's own folder. */
  agent: string;
  project: string;
}

/** Gives each test of a suite its own folders for Pi and a project. */
export function useFolders(): Folders {
  const folders: Folders = { agent: "", project: "" };
  let root: string;
  const previous = process.env.PI_CODING_AGENT_DIR;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-skills-")));
    folders.agent = join(root, "agent");
    folders.project = join(root, "project");
    mkdirSync(folders.agent);
    mkdirSync(join(folders.project, ".pi"), { recursive: true });
    process.env.PI_CODING_AGENT_DIR = folders.agent;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return folders;
}

/** Writes a value to a file as JSON. */
export function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

/** Writes the user's or a project's `mcp.json`. */
export function configure(folder: string, mcpServers: Record<string, unknown>): void {
  writeJson(join(folder, "mcp.json"), { mcpServers });
}

interface SessionOptions {
  folders: Folders;
  hasUI?: boolean;
  trusted?: boolean;
  parent?: string;
  /** The ID of a session to resume. */
  id?: string;
  /** What `pi.getMcpServers()` returns. */
  registered?: ServerSources["registered"];
  /** Names of the user's own skills, which Pi prefers. */
  ownSkills?: string[];
  /** Whether Pi's own MCP support is on. It is by default. */
  hasBuiltInMcp?: boolean;
}

/** A session running its own instance of the extension, with the parts of Pi that the extension uses. */
export class Session {
  readonly id: string;
  readonly notifications: string[] = [];
  /** The text put back in the editor. */
  editorText?: string;
  /** The SKILL.md files that Pi lists, by the name of the skill. */
  skills = new Map<string, string>();
  private readonly options: SessionOptions;
  private readonly handlers = new Map<string, Handler>();
  private readonly ctx: ExtensionContext;

  constructor(options: SessionOptions) {
    this.options = options;
    this.id = options.id ?? randomUUID();
    const { folders, hasUI = true, trusted = true, hasBuiltInMcp = options.parent === undefined } = options;
    const pi = {
      on: (event: string, handler: Handler) => this.handlers.set(event, handler),
      getMcpServers: () => options.registered ?? [],
      getCommands: () => [
        ...(hasBuiltInMcp ? [{ name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp" } }] : []),
        ...[...this.skills].map(([name, path]) => ({ name: `skill:${name}`, source: "skill", sourceInfo: { path } })),
      ],
    };
    // The extension uses only these parts of the API and, below, of the context.
    extension(pi as unknown as ExtensionAPI);
    this.ctx = {
      cwd: folders.project,
      mode: hasUI ? "tui" : "print",
      hasUI,
      signal: undefined,
      isProjectTrusted: () => trusted,
      modelRegistry: { getApiKeyForProvider: async (provider: string) => `${provider}-credential` },
      sessionManager: {
        getSessionId: () => this.id,
        getHeader: () => ({ type: "session", id: this.id, parentSession: options.parent }),
      },
      ui: {
        notify: (message: string) => hasUI && this.notifications.push(message),
        setStatus: () => {},
        setEditorText: (text: string) => {
          this.editorText = text;
        },
      },
    } as unknown as ExtensionContext;
  }

  /** Starts a session, which lists the skills like Pi does. */
  static async start(options: SessionOptions): Promise<Session> {
    const session = new Session(options);
    await session.discover();
    return session;
  }

  async discover(): Promise<void> {
    const event = { type: "resources_discover", cwd: this.options.folders.project, reason: "startup" };
    const result = (await this.emit(event)) as { skillPaths: string[] } | undefined;
    this.skills = new Map((this.options.ownSkills ?? []).map((name) => [name, `/own/${name}/SKILL.md`]));
    for (const path of result?.skillPaths ?? []) {
      const { name } = parseFrontmatter(readFileSync(path, "utf8")).frontmatter;
      if (!this.skills.has(name as string)) this.skills.set(name as string, path);
    }
  }

  subagent(): Promise<Session> {
    return Session.start({ ...this.options, id: undefined, parent: this.id });
  }

  async end(): Promise<void> {
    await this.emit({ type: "session_shutdown", reason: "quit" });
  }

  /** Ends the session like a crash of its process: nothing is told, and only the files are left. */
  crash(): void {
    const registry = Reflect.get(globalThis, Symbol.for("@nat-e/pi-mcp-skills/catalogs/v1")) as Map<string, unknown>;
    registry.delete(this.id);
  }

  /** The names of all listed skills. */
  get names(): string[] {
    return [...this.skills.keys()].sort();
  }

  /** Returns the path of a file of a listed skill. */
  path(name: string, file = "SKILL.md"): string {
    const path = this.skills.get(name);
    assert.ok(path, `${name} isn't listed: ${this.names.join(", ")}`);
    return join(dirname(path), file);
  }

  /** Returns what the model sees when it reads a file: its text, or why it can't. */
  async read(path: string): Promise<{ text: string } | { blocked: string }> {
    const { input, blocked } = await this.callTool("read", { path });
    return blocked === undefined ? { text: readFileSync(input.path as string, "utf8") } : { blocked };
  }

  /** Returns the input that a tool runs with, or why it doesn't run. */
  async callTool(
    toolName: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ input: Record<string, unknown>; blocked?: string }> {
    const ctx = { ...this.ctx, signal };
    const result = (await this.emit({ type: "tool_call", toolName, input }, ctx)) as { reason?: string } | undefined;
    return { input, blocked: result?.reason };
  }

  /** Returns what the model gets for a message, once the extension and then Pi changed it, or undefined for nothing. */
  async send(text: string): Promise<string | undefined> {
    const result = (await this.emit({ type: "input", text, source: "interactive" })) as
      | { action: string; text?: string }
      | undefined;
    if (result?.action === "handled") return undefined;
    const sent = result?.text ?? text;
    const command = /^\/skill:(\S+)/.exec(sent);
    const path = command && this.skills.get(command[1]);
    return path ? parseFrontmatter(readFileSync(path, "utf8")).body : sent;
  }

  private async emit(event: { type: string; [field: string]: unknown }, ctx = this.ctx): Promise<unknown> {
    return this.handlers.get(event.type)?.(event, ctx);
  }
}
