import type { SkillCatalog } from "./catalog.ts";
import { describeError } from "./errors.ts";
import { resolveToolPath } from "./paths.ts";

interface ToolCall {
  toolName: string;
  input: Record<string, unknown>;
}

/** Pi's tools that show what is at their `path`. */
const FILE_TOOLS = new Set(["read", "grep", "find", "ls"]);
/** Tools that write a path without showing what is at it. */
const WRITING_TOOLS = new Set(["write", "edit"]);

/**
 * Loads the skills whose files a tool is about to use. This covers all tools, as the model can open a file with `bash`
 * too.
 *
 * @param cwd The folder that relative paths start from.
 * @returns The reason why the tool must not run, or undefined if it can.
 */
export async function prepareToolCall(
  catalog: SkillCatalog,
  { toolName, input }: ToolCall,
  cwd: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (WRITING_TOOLS.has(toolName)) return undefined;
  try {
    if (FILE_TOOLS.has(toolName)) {
      const path = resolveToolPath(typeof input.path === "string" ? input.path : ".", cwd);
      const checkedPath = await catalog.loadPath(path, { allowFolder: toolName !== "read", signal });
      if (checkedPath !== undefined) input.path = checkedPath;
    } else {
      await catalog.loadMentioned(collectTexts(input).join("\n"), signal);
    }
    return undefined;
  } catch (error) {
    return describeError(error);
  }
}

/** Returns all texts in a value, however deep. */
function collectTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap((item) => collectTexts(item)) : [];
}
