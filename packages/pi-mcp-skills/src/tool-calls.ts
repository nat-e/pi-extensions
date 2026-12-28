import { join } from "node:path";
import type { SkillFolder } from "./cache.ts";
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
 * Loads the skills whose files a tool is about to use, and points its input to the checked files. This covers all
 * tools, as the model can open a file with `bash` too.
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
  const { key, name, file } = location;
  if (key === undefined || name === undefined) {
    return "This folder holds skills of MCP servers that may not be loaded. Use the folder of one skill instead.";
  }
  const listed = catalog.findByKey(key);
  if (!listed) return describeUnknown(catalog, name);

  const { folder } = await catalog.load(listed.name, signal);
  const path = name === folder.name ? findListedPath(folder, file, toolName !== "read") : undefined;
  if (path === undefined) return describeUnlisted(folder);
  input.path = join(folder.path, path);
  return undefined;
}

/** Returns the path of a listed file, or of a folder with listed files, as the server writes it. */
function findListedPath({ entry }: SkillFolder, path: string, allowFolder: boolean): string | undefined {
  const wanted = fileSystemKey(path);
  const paths = entry.files.map((file) => file.path);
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
  const { known, unknown } = catalog.findFolders(collectTexts(input).join("\n"));
  if (unknown) return describeUnknown(catalog, unknown.name);
  for (const { key, name } of known) {
    const { folder } = await catalog.load(name, signal);
    if (folder.key !== key) replaceTexts(input, new RegExp(key, "gi"), folder.key);
  }
  return undefined;
}

/** A path from another session, whose content can't be checked here. */
function describeUnknown(catalog: SkillCatalog, name: string | undefined): string {
  const folder = name === undefined ? undefined : catalog.find(name);
  return folder
    ? `The skill "${folder.name}" has changed since. Read ${folder.skillFile} instead.`
    : "This skill of an MCP server isn't available in this session. The user can run /reload to list the skills again.";
}

function describeUnlisted({ name, entry }: SkillFolder): string {
  const paths = entry.files.map(({ path }) => path).filter((path) => path !== SKILL_FILE);
  const shown = paths.slice(0, MAX_SHOWN_PATHS).join(", ");
  const others = paths.length > MAX_SHOWN_PATHS ? ` and ${paths.length - MAX_SHOWN_PATHS} more` : "";
  const files =
    paths.length > 0 ? `Its files are ${SKILL_FILE}, ${shown}${others}.` : `Its only file is ${SKILL_FILE}.`;
  return `The skill "${name}" has no such file. ${files}`;
}

function collectTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(collectTexts) : [];
}

/** Replaces a pattern in all texts of an object or array, in place. */
function replaceTexts(container: object, pattern: RegExp, replacement: string): void {
  for (const [key, value] of Object.entries(container)) {
    if (typeof value === "string") Object.assign(container, { [key]: value.replace(pattern, replacement) });
    else if (typeof value === "object" && value !== null) replaceTexts(value, pattern, replacement);
  }
}
