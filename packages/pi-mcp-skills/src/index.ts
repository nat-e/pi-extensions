import { resolve } from "node:path";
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
  /** The number of sessions that use it. */
  userCount: number;
  /** What the servers of the session depend on besides Pi's own configuration. */
  scope: string;
}

/** One session's use of a catalog. */
interface Membership {
  catalog: SkillCatalog;
  discovery: Promise<void>;
  /** Whether the catalog was made for this session, not for its parent. */
  isOwn: boolean;
  /** Ends the use, and all that the catalog does if this was the last. */
  leave: () => Promise<void>;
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
  let membership: Membership | undefined;

  pi.on("resources_discover", async (event, ctx) => {
    const joined = joinCatalog(pi, ctx, event.cwd);
    membership = joined;
    await joined.discovery;
    // Pi's context can't be used once the session has ended.
    if (membership !== joined) return;
    const { problems, skillFiles } = joined.catalog;
    if (joined.isOwn && problems.length > 0) {
      ctx.ui.notify(`Some skills of MCP servers are missing:\n  ${problems.join("\n  ")}`, "warning");
    }
    return { skillPaths: skillFiles };
  });

  pi.on("session_shutdown", async () => {
    const left = membership;
    membership = undefined;
    await left?.leave();
  });

  // Runs before Pi replaces the command with the content of the SKILL.md. Must not throw, as Pi would then go on
  // with the placeholder.
  pi.on("input", async ({ text }, ctx) => {
    if (!membership || !text.startsWith(SKILL_COMMAND)) return;
    const { catalog } = membership;
    const [command] = text.split(" ", 1);
    const name = command.slice(SKILL_COMMAND.length);
    const folder = catalog.find(name);
    const listed = pi.getCommands().find(({ source, name }) => source === "skill" && `/${name}` === command);
    // Pi keeps the user's own skill if both have the same name.
    if (!folder || !listed?.sourceInfo.path.includes(folder.key)) return;

    ctx.ui.setStatus(STATUS_KEY, `Loading ${name}…`);
    try {
      const loaded = await catalog.load(name, ctx.signal);
      if (!loaded.isNewer) return;
      return { action: "transform", text: expandCommand(loaded, text.slice(command.length).trim()) };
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
    const reason = membership && (await prepareToolCall(membership.catalog, event, ctx.cwd, ctx.signal));
    return reason === undefined ? undefined : { block: true, reason };
  });
}

/**
 * Whether Pi itself connects to MCP servers in this session. The user can turn that off, for a run or in the settings,
 * or replace it with another extension.
 */
function hasBuiltInMcp(pi: ExtensionAPI): boolean {
  return pi.getCommands().some(({ source, sourceInfo }) => source === "extension" && sourceInfo.path === "builtin:mcp");
}

/**
 * Lists the skills of the session's servers. A subagent in the same process uses what its parent session listed, which
 * takes no time and doesn't start local servers again.
 */
function joinCatalog(pi: ExtensionAPI, ctx: ExtensionContext, cwd: string): Membership {
  const registry = sharedCatalogs();
  const id = ctx.sessionManager.getSessionId();
  // The user can set this to a relative path.
  const agentDir = resolve(getAgentDir());
  const projectTrusted = ctx.isProjectTrusted();
  const scope = JSON.stringify([agentDir, cwd, projectTrusted]);
  // A fork's parentSession is a file path, which never matches a session ID.
  const parentId = ctx.sessionManager.getHeader()?.parentSession;
  const inherited = parentId === undefined ? undefined : registry.get(parentId);
  const isOwn = inherited?.scope !== scope;

  let shared = inherited;
  if (!shared || isOwn) {
    // A subagent often runs without Pi's own MCP support, even if its parent has it.
    const isEnabled = inherited !== undefined || hasBuiltInMcp(pi);
    const servers = isEnabled ? readServers({ agentDir, cwd, projectTrusted, registered: pi.getMcpServers() }) : [];
    const { modelRegistry } = ctx;
    const providerToken = (provider: string) => modelRegistry.getApiKeyForProvider(provider);
    const catalog = new SkillCatalog({ agentDir, cwd, providerToken });
    shared = { catalog, discovery: catalog.discover(servers), userCount: 0, scope };
  }
  const joined = shared;
  joined.userCount++;
  registry.set(id, joined);
  return {
    catalog: joined.catalog,
    discovery: joined.discovery,
    isOwn,
    async leave() {
      // A resumed subagent may already have entered again under the same ID.
      if (registry.get(id) === joined) registry.delete(id);
      joined.userCount--;
      if (joined.userCount === 0) await joined.catalog.close();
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
