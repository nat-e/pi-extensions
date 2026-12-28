import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { type LoadedSkill, SkillCatalog } from "./catalog.ts";
import { describeError } from "./errors.ts";
import { readServers } from "./servers.ts";
import { prepareToolCall } from "./tool-calls.ts";

interface SharedCatalog {
  catalog: SkillCatalog;
  /** Settles when the skills are listed. */
  discovery: Promise<void>;
  /** What the servers of the session depend on besides Pi's own configuration. */
  scope: string;
}

// Pi evaluates the extension once per session, so module variables aren't shared: the catalogs live on globalThis,
// under the ID of every session that uses them. Change the key's version when SkillCatalog's interface changes.
const REGISTRY_KEY = Symbol.for("@nat-e/pi-mcp-skills/catalogs/v1");
const SKILL_COMMAND = "/skill:";
const STATUS_KEY = "mcp-skills";

function sharedCatalogs(): Map<string, SharedCatalog> {
  const global = globalThis as { [REGISTRY_KEY]?: Map<string, SharedCatalog> };
  global[REGISTRY_KEY] ??= new Map();
  return global[REGISTRY_KEY];
}

export default function mcpSkills(pi: ExtensionAPI): void {
  let catalog: SkillCatalog | undefined;
  let leave: (() => Promise<void>) | undefined;

  pi.on("resources_discover", async (event, ctx) => {
    if (isMcpDisabled(pi)) return;
    const joined = joinCatalog(pi, ctx, event.cwd);
    catalog = joined.catalog;
    leave = joined.leave;
    await joined.discovery;
    if (joined.isOwn && catalog.problems.length > 0) {
      ctx.ui.notify(`Some skills of MCP servers are missing:\n  ${catalog.problems.join("\n  ")}`, "warning");
    }
    return { skillPaths: catalog.skillFiles };
  });

  pi.on("session_shutdown", async () => {
    await leave?.();
  });

  // Runs before Pi replaces the command with the content of the SKILL.md. Must not throw, as Pi would then go on
  // with the placeholder.
  pi.on("input", async ({ text }, ctx) => {
    if (!catalog || !text.startsWith(SKILL_COMMAND)) return;
    const [command] = text.split(" ", 1);
    const name = command.slice(SKILL_COMMAND.length);
    const folder = catalog.find(name);
    // Pi keeps the user's own skill if both have the same name.
    const listed = pi
      .getCommands()
      .find((candidate) => candidate.source === "skill" && `/${candidate.name}` === command);
    if (!folder || listed?.sourceInfo.path !== folder.skillFile) return;

    ctx.ui.setStatus(STATUS_KEY, `Loading ${name}…`);
    try {
      const loaded = await catalog.load(name, ctx.signal);
      if (loaded.isNewer)
        return { action: "transform", text: expandCommand(loaded, text.slice(command.length).trim()) };
      return;
    } catch (error) {
      const message = describeError(error);
      if (ctx.hasUI) {
        ctx.ui.notify(message, "error");
        if (ctx.mode === "tui") ctx.ui.setEditorText(text);
        return { action: "handled" };
      }
      // Nobody would see a notice, so the model has to tell.
      return {
        action: "transform",
        text: `I sent "${command}", but it failed. ${message} Tell me this, and do nothing else.`,
      };
    } finally {
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    const reason = await prepareToolCall(catalog, event, ctx.signal);
    return reason === undefined ? undefined : { block: true, reason };
  });
}

/** Whether the user turned MCP off, for this run or in their settings. */
function isMcpDisabled(pi: ExtensionAPI): boolean {
  return process.argv.includes("--no-mcp") || (pi.getSettings().extensions ?? []).includes("-builtin:mcp");
}

/**
 * Lists the skills of the session's servers. A subagent in the same process uses what its parent session listed, which
 * takes no time and doesn't start local servers again.
 */
function joinCatalog(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  cwd: string,
): Omit<SharedCatalog, "scope"> & { isOwn: boolean; leave: () => Promise<void> } {
  const registry = sharedCatalogs();
  const id = ctx.sessionManager.getSessionId();
  const projectTrusted = ctx.isProjectTrusted();
  const scope = JSON.stringify([getAgentDir(), cwd, projectTrusted]);
  // A fork's parentSession is a file path, which never matches a session ID.
  const parentId = ctx.sessionManager.getHeader()?.parentSession;
  const inherited = parentId === undefined ? undefined : registry.get(parentId);
  const isOwn = inherited?.scope !== scope;

  let shared = inherited;
  if (!shared || isOwn) {
    const { modelRegistry } = ctx;
    const agentDir = getAgentDir();
    const servers = readServers({ agentDir, cwd, projectTrusted, registered: pi.getMcpServers() });
    const providerToken = (provider: string) => modelRegistry.getApiKeyForProvider(provider);
    const catalog = new SkillCatalog({ agentDir, cwd, providerToken });
    shared = { catalog, discovery: catalog.discover(servers), scope };
  }
  const joined = shared;
  registry.set(id, joined);
  return {
    catalog: joined.catalog,
    discovery: joined.discovery,
    isOwn,
    async leave() {
      // A resumed subagent may already have entered again under the same ID.
      if (registry.get(id) === joined) registry.delete(id);
      if (isOwn) await joined.catalog.close();
    },
  };
}

/** Returns what Pi makes of a skill's command. Pi itself can only do that for the version it lists. */
function expandCommand({ folder, text }: LoadedSkill, request: string): string {
  const { name, path, skillFile } = folder;
  const instructions = stripFrontmatter(text).trim();
  const block = `<skill name="${name}" location="${skillFile}">\nReferences are relative to ${path}.\n\n${instructions}\n</skill>`;
  return request === "" ? block : `${block}\n\n${request}`;
}
