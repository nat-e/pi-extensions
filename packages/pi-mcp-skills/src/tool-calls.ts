import { posix } from "node:path";
import type { SkillFolder } from "./cache.ts";
import { findKeys, type SkillCatalog } from "./catalog.ts";
import { isRecord, SKILL_FILE } from "./entry.ts";
import { describeError } from "./errors.ts";

/** Tools that write a path without showing what is at it. */
const WRITING_TOOLS = new Set(["write", "edit"]);

/**
 * Loads the skills whose files a tool is about to use, and points its input to the newer version of a skill that has
 * changed. This covers all tools, as the model can open a file with `bash` too.
 *
 * @param catalog The skills of the session, or undefined if it has none.
 * @returns Why the tool must not run, or undefined if it can.
 */
export async function prepareToolCall(
  catalog: SkillCatalog | undefined,
  { toolName, input }: { toolName: string; input: Record<string, unknown> },
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (WRITING_TOOLS.has(toolName)) return undefined;
  const texts: string[] = [];
  mapTexts(input, (text) => {
    texts.push(text);
    return text;
  });

  for (const key of findKeys(texts.join("\n"))) {
    const folder = catalog?.findByKey(key);
    if (!catalog || !folder) return describeUnknown(catalog, texts.join("\n"), key);
    try {
      const loaded = await catalog.load(folder.name, signal);
      if (loaded.folder.key !== key) mapTexts(input, (text) => text.replaceAll(key, loaded.folder.key));
      if (toolName === "read" && typeof input.path === "string") {
        const problem = checkPath(loaded.folder, input.path);
        if (problem) return problem;
      }
    } catch (error) {
      return describeError(error);
    }
  }
  return undefined;
}

/** A path from another session, whose content can't be checked here. */
function describeUnknown(catalog: SkillCatalog | undefined, text: string, key: string): string {
  const name = new RegExp(`${key}[\\\\/]+([a-z0-9-]+)`).exec(text)?.[1];
  const folder = name === undefined ? undefined : catalog?.find(name);
  return folder
    ? `The skill "${folder.name}" has changed since. Read ${folder.skillFile} instead.`
    : "This skill of an MCP server isn't available in this session. The user can run /reload to list the skills again.";
}

/** Returns why a file must not be read as part of a skill, or undefined if the server listed it. */
function checkPath({ key, name, entry }: SkillFolder, path: string): string | undefined {
  const inside = path.slice(path.indexOf(key) + key.length).replaceAll("\\", "/");
  const relative = posix.relative(`/${name}`, posix.normalize(`/${inside}`));
  if (entry.files.some((file) => file.path === relative)) return undefined;
  const paths = entry.files.map((file) => file.path).filter((file) => file !== SKILL_FILE);
  const known = paths.length > 0 ? `Its supporting files are: ${paths.slice(0, 50).join(", ")}` : "It has only that";
  return `The skill "${name}" has no such file besides its ${SKILL_FILE}. ${known}.`;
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
