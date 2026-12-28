import type { SkillCatalog } from "./catalog.ts";
import { SKILL_FILE } from "./entry.ts";
import { describeError } from "./errors.ts";
import { fileSystemKey, resolveToolPath } from "./paths.ts";

interface ToolCall {
  toolName: string;
  input: Record<string, unknown>;
}

/** Pi's tools that show what is at their `path`. */
const FILE_TOOLS = new Set(["read", "grep", "find", "ls"]);
/** Tools that write a path without showing what is at it. */
const WRITING_TOOLS = new Set(["write", "edit"]);
const MAX_SHOWN_PATHS = 50;

/**
 * Loads the skills whose files a tool is about to use. This covers all tools, as the model can open a file with `bash`
 * too.
 *
 * @param cwd The folder that relative paths start from.
 * @returns Why the tool must not run, or undefined if it can.
 */
export async function prepareToolCall(
  catalog: SkillCatalog,
  call: ToolCall,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (WRITING_TOOLS.has(call.toolName)) return undefined;
  try {
    return FILE_TOOLS.has(call.toolName)
      ? await prepareFileTool(catalog, call, cwd, signal)
      : await prepareOtherTool(catalog, call, signal);
  } catch (error) {
    return describeError(error);
  }
}

async function prepareFileTool(
  catalog: SkillCatalog,
  { toolName, input }: ToolCall,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const location = catalog.locate(resolveToolPath(typeof input.path === "string" ? input.path : ".", cwd));
  if (!location) return undefined;
  const { name, file } = location;
  if (name === undefined) {
    return "This folder holds skills of MCP servers that may not be loaded. Use the folder of one skill instead.";
  }
  if (!catalog.has(name)) return describeUnknown(catalog, []);

  await catalog.load(name, signal);
  const paths = catalog.listedPaths(name);
  const path = findListedPath(paths, file, toolName !== "read");
  if (path === undefined) return describeUnlisted(name, paths);
  // Also for the path of an earlier session, as in the history of a fork.
  input.path = catalog.path(name, path);
  return undefined;
}

/** Returns a path of a file, or of a folder with files, as the server writes it. */
function findListedPath(paths: string[], path: string, allowFolder: boolean): string | undefined {
  const wanted = fileSystemKey(path);
  const file = paths.find((candidate) => fileSystemKey(candidate) === wanted);
  if (file !== undefined || !allowFolder) return file;
  if (path === "") return "";
  const inside = paths.find((candidate) => fileSystemKey(candidate).startsWith(`${wanted}/`));
  return inside?.split("/").slice(0, path.split("/").length).join("/");
}

async function prepareOtherTool(
  catalog: SkillCatalog,
  { input }: ToolCall,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const { names, hasOther } = catalog.findInText(collectTexts(input).join("\n"));
  if (hasOther) return describeUnknown(catalog, names);
  for (const name of names) await catalog.load(name, signal);
  return undefined;
}

/** A path from another session, whose content can't be checked here. */
function describeUnknown(catalog: SkillCatalog, names: string[]): string {
  const paths = names.filter((name) => catalog.has(name)).map((name) => catalog.path(name, SKILL_FILE));
  return paths.length > 0
    ? `This path is from another session. Read ${paths.join(" or ")} instead.`
    : "This skill of an MCP server isn't available in this session. The user can run /reload to list the skills again.";
}

function describeUnlisted(name: string, paths: string[]): string {
  const shown = paths.slice(0, MAX_SHOWN_PATHS).join(", ");
  const others = paths.length > MAX_SHOWN_PATHS ? ` and ${paths.length - MAX_SHOWN_PATHS} more` : "";
  return `The skill "${name}" has no such file. It has: ${shown}${others}.`;
}

function collectTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(collectTexts) : [];
}
