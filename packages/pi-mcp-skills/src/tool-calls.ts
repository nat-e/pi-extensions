import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SkillFolder } from "./cache.ts";
import type { SkillCatalog } from "./catalog.ts";
import { fileSystemKey, isRecord, SKILL_FILE } from "./entry.ts";
import { describeError } from "./errors.ts";
import { expandHome } from "./servers.ts";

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
  const [server, key, ...inside] = location;
  const listed = key === undefined ? undefined : catalog.findByKey(key);
  if (!listed) {
    return toolName === "read" || key !== undefined
      ? describeUnknown(catalog, inside[0])
      : `This folder holds the skills of ${server ? "an MCP server" : "MCP servers"}, which may not be loaded. Use the folder of one skill instead.`;
  }

  const { folder } = await catalog.load(listed.name, signal);
  if (toolName !== "read") {
    input.path = join(folder.path, "..", ...inside);
    return undefined;
  }
  const [name, ...path] = inside;
  const wanted = fileSystemKey(path.join("/"));
  const file = folder.entry.files.find((candidate) => fileSystemKey(candidate.path) === wanted);
  if (name === undefined || fileSystemKey(name) !== folder.name || !file) return describeUnlisted(folder);
  input.path = join(folder.path, file.path);
  return undefined;
}

async function prepareOtherTool(
  catalog: SkillCatalog,
  { input }: ToolCall,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const texts: string[] = [];
  mapTexts(input, (text) => {
    texts.push(text);
    return text;
  });
  const { known, unknown } = catalog.findKeys(texts.join("\n"));
  if (unknown) return describeUnknown(catalog, unknown.name);
  for (const { key, name } of known) {
    const { folder } = await catalog.load(name, signal);
    if (folder.key !== key) mapTexts(input, (text) => text.replaceAll(key, folder.key));
  }
  return undefined;
}

/** Returns the absolute path that Pi's file tools would open. */
function resolveToolPath(path: string, cwd: string): string {
  const plain = path.replace(/^@/, "");
  if (!plain.startsWith("file://")) return resolve(cwd, expandHome(plain));
  try {
    return fileURLToPath(plain);
  } catch {
    // The tool refuses it too.
    return resolve(cwd, plain);
  }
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

/** Replaces every text in a value, in place. */
function mapTexts(value: unknown, change: (text: string) => string): void {
  if (!isRecord(value) && !Array.isArray(value)) return;
  const container = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(container)) {
    if (typeof child === "string") container[key] = change(child);
    else mapTexts(child, change);
  }
}
