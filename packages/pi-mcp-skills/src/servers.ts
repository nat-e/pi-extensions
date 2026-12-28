import { type ExecException, exec, execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONFIG_DIR_NAME,
  getShellConfig,
  type RegisteredMcpServer,
  SHELL_COMMAND_ENV_VAR,
} from "@earendil-works/pi-coding-agent";
import {
  isMcpServerOverride,
  type McpHttpServerConfig,
  type McpStdioServerConfig,
  mcpNamespace,
  validateMcpServerConfig,
} from "@earendil-works/pi-mcp";
import { SkillError } from "./errors.ts";
import { isRecord } from "./values.ts";

/** A server at a URL. */
export interface HttpServer {
  kind: "http";
  name: string;
  config: McpHttpServerConfig;
  /** The provider whose `/login` credential the server gets: the `auth` field. */
  provider?: string;
}

/** A local server, which is started for each connection. */
export interface StdioServer {
  kind: "stdio";
  name: string;
  config: McpStdioServerConfig;
}

/** A server that the user set up in Pi. */
export type Server = HttpServer | StdioServer;

/** The places that servers are configured in. */
export interface ServerSources {
  agentDir: string;
  cwd: string;
  /** Whether the user trusts the project, whose own servers are left out otherwise. */
  projectTrusted: boolean;
  /** The servers of extensions: `pi.getMcpServers()`. */
  registered: readonly Pick<RegisteredMcpServer, "name" | "config">[];
}

const BYTE_ORDER_MARK = /^\uFEFF/;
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

  const configured = new Set([...servers.keys()].map((name) => mcpNamespace(name)));
  for (const { name, config } of registered) {
    if (!configured.has(mcpNamespace(name))) addServer(servers, parseServer(name, config));
  }
  return [...servers.values()].filter(({ config }) => config.enabled !== false);
}

function readConfigFile(path: string): Array<[string, unknown]> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(BYTE_ORDER_MARK, ""));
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
    const shell = process.platform === "win32" ? findBash() : undefined;
    if (!shell) {
      exec(command, options, onEnd).stdin?.end();
      return;
    }
    // How the command gets there depends on the kind of Bash.
    const { commandTransport = "argv" } = shell;
    const args = commandTransport === "argv" ? [...shell.args, command] : shell.args;
    const env = commandTransport === "env" ? { ...process.env, [SHELL_COMMAND_ENV_VAR]: command } : process.env;
    const child = execFile(shell.shell, args, { ...options, env }, onEnd);
    // The shell can end before it has read the command, which `onEnd` reports.
    child.stdin?.on("error", () => {});
    child.stdin?.end(commandTransport === "stdin" ? command : undefined);
  });
}

function findBash(): ReturnType<typeof getShellConfig> | undefined {
  try {
    return getShellConfig();
  } catch {
    return undefined;
  }
}
