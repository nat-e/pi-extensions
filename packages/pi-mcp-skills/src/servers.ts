import { type ChildProcess, type ExecException, exec, execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getShellConfig } from "@earendil-works/pi-coding-agent";
import {
  isMcpServerOverride,
  type McpHttpServerConfig,
  type McpStdioServerConfig,
  mcpNamespace,
  validateMcpServerConfig,
} from "@earendil-works/pi-mcp";
import { isRecord } from "./entry.ts";
import { SkillError } from "./errors.ts";

export interface HttpServer {
  kind: "http";
  name: string;
  config: McpHttpServerConfig;
  /** The provider whose `/login` credential the server gets: the `auth` field. */
  provider?: string;
}

export interface StdioServer {
  kind: "stdio";
  name: string;
  config: McpStdioServerConfig;
}

/** A server that the user set up in Pi. */
export type Server = HttpServer | StdioServer;

export interface ServerSources {
  agentDir: string;
  cwd: string;
  /** Whether the user trusts the project, whose own servers are left out otherwise. */
  projectTrusted: boolean;
  /** The servers of extensions: `pi.getMcpServers()`. */
  registered: readonly { name: string; config: unknown }[];
}

const COMMAND_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** The fields of a server that a project may change without defining the server itself. */
const OVERRIDE_FIELDS = new Set(["enabled", "exposure", "toolExposure"]);
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VARIABLE_REFERENCE = /\$(?:([$!])|\{([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

/**
 * Returns the enabled servers, by the rules of Pi's own MCP support. Leaves out invalid ones without a word, as Pi
 * already reports them.
 */
export function readServers({ agentDir, cwd, projectTrusted, registered }: ServerSources): Server[] {
  const servers = new Map<string, Server>();
  for (const [name, entry] of readConfigFile(join(agentDir, "mcp.json"))) {
    addServer(servers, parseServer(name, entry));
  }
  if (projectTrusted) {
    for (const [name, entry] of readConfigFile(join(cwd, CONFIG_DIR_NAME, "mcp.json"))) {
      if (isRecord(entry) && isMcpServerOverride(entry)) {
        const base = servers.get(name);
        const isAllowed = Object.keys(entry).every((field) => OVERRIDE_FIELDS.has(field));
        const server = base && isAllowed ? parseServer(name, { ...base.config, ...entry }) : undefined;
        if (server) servers.set(name, server);
        continue;
      }
      const server = parseServer(name, entry);
      // A project must not choose where a stored credential goes.
      if (server?.kind === "http" && server.provider !== undefined) continue;
      addServer(servers, server);
    }
  }

  const configured = new Set([...servers.keys()].map(mcpNamespace));
  for (const { name, config } of registered) {
    if (!configured.has(mcpNamespace(name))) addServer(servers, parseServer(name, config));
  }
  return [...servers.values()].filter(({ config }) => config.enabled !== false);
}

function readConfigFile(path: string): [string, unknown][] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return isRecord(parsed) && isRecord(parsed.mcpServers) ? Object.entries(parsed.mcpServers) : [];
  } catch {
    return [];
  }
}

function parseServer(name: string, entry: unknown): Server | undefined {
  // Pi accepts every redirect URI that its own sign-in supports, which doesn't matter here.
  const result = validateMcpServerConfig(name, entry, { checkMetadataDocumentCallback: () => undefined });
  if (result.kind === "invalid") return undefined;
  if (result.kind === "stdio") return { kind: "stdio", name, config: result.config };
  const { auth, url } = result.config;
  if (auth === undefined) return { kind: "http", name, config: result.config };
  const provider = isRecord(auth) && typeof auth.provider === "string" ? auth.provider : "";
  // Like Pi: a provider's credential is never sent unencrypted to another machine.
  const { protocol, hostname } = new URL(url);
  if (provider === "" || (protocol !== "https:" && !LOOPBACK_HOSTS.has(hostname))) return undefined;
  return { kind: "http", name, config: result.config, provider };
}

/** Adds a server, or replaces the one of the same name. A name that differs only in `-` and `_` is refused. */
function addServer(servers: Map<string, Server>, server: Server | undefined): void {
  if (!server) return;
  const namespace = mcpNamespace(server.name);
  if ([...servers.keys()].some((name) => name !== server.name && mcpNamespace(name) === namespace)) return;
  servers.set(server.name, server);
}

/** Replaces `~` at the start of a path with the home directory. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  const isInHome = path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"));
  return isInHome ? join(homedir(), path.slice(2)) : path;
}

/**
 * Returns the headers or environment variables of a server, with `${VAR}` and `!command` replaced.
 *
 * @throws {SkillError} If one has no value. The message names only the field, as a value can hold a credential.
 */
export async function resolveValues(
  values: Record<string, string> | undefined,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  const entries = Object.entries(values ?? {}).map(async ([field, value]) => {
    const resolved = value.startsWith("!") ? await runCommand(value.slice(1), signal) : expandVariables(value);
    if (resolved === undefined) throw new SkillError(`the value of ${field} in its configuration can't be resolved`);
    return [field, resolved] as const;
  });
  return Object.fromEntries(await Promise.all(entries));
}

function expandVariables(value: string): string | undefined {
  let isComplete = true;
  const expanded = value.replace(VARIABLE_REFERENCE, (match, escaped, braced, bare) => {
    if (escaped) return escaped;
    if (braced !== undefined && !VARIABLE.test(braced)) return match;
    const variable = process.env[braced ?? bare];
    if (!variable) isComplete = false;
    return variable ?? "";
  });
  return isComplete ? expanded : undefined;
}

function runCommand(command: string, signal: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve) => {
    const options = { timeout: COMMAND_TIMEOUT_MS, signal, encoding: "utf8", windowsHide: true } as const;
    const onEnd = (error: ExecException | null, stdout: string) => {
      resolve(error ? undefined : stdout.trim() || undefined);
    };
    startCommand(command, options, onEnd).stdin?.end();
  });
}

/** Starts a command in the shell that Pi uses for these: Bash on Windows if there is one, else the system's own. */
function startCommand(
  command: string,
  options: { timeout: number; signal: AbortSignal; encoding: "utf8"; windowsHide: boolean },
  onEnd: (error: ExecException | null, stdout: string) => void,
): ChildProcess {
  if (process.platform === "win32") {
    try {
      const { shell, args, commandTransport = "argv" } = getShellConfig();
      if (commandTransport === "argv") return execFile(shell, [...args, command], options, onEnd);
    } catch {
      // There is no Bash.
    }
  }
  return exec(command, options, onEnd);
}
