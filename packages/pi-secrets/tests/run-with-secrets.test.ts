import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";

interface Result {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}
type Execute = (
  toolCallId: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  onUpdate: undefined,
  ctx: ExtensionContext,
) => Promise<Result>;

/** Returns the `execute` of each tool the extension registers. */
function loadTools(): Map<string, Execute> {
  const tools = new Map<string, Execute>();
  const pi = {
    on: () => {},
    registerTool: (tool: { name: string; execute: Execute }) => {
      tools.set(tool.name, tool.execute);
    },
  };
  // The extension calls only `on` and `registerTool`.
  extension(pi as unknown as ExtensionAPI);
  return tools;
}

describe("run_with_secrets", () => {
  const run = loadTools().get("run_with_secrets");
  let folder: string;
  // The tool reads only `cwd` from the context.
  const ctx = () => ({ cwd: folder }) as ExtensionContext;
  const execute = (params: Record<string, unknown>) => {
    assert.ok(run);
    return run(
      /* toolCallId= */ "call",
      { command: "pwd", ...params },
      /* signal= */ undefined,
      /* onUpdate= */ undefined,
      ctx(),
    );
  };

  before(async () => {
    folder = await mkdtemp(join(tmpdir(), "pi-secrets-"));
    await writeFile(join(folder, "file"), "");
    await symlink("loop", join(folder, "loop"));
  });
  after(() => rm(folder, { recursive: true, force: true }));

  it("runs in the given folder", async () => {
    const result = await execute({ cwd: folder });
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /^Exit code: 0\n/);
  });

  it("reports a missing folder", async () => {
    const missing = join(folder, "missing");
    const result = await execute({ cwd: missing });
    assert.deepEqual(result, {
      content: [{ type: "text", text: `Folder not found: ${missing}` }],
      details: {},
      isError: true,
    });
  });

  it("reports a file given as the folder", async () => {
    const file = join(folder, "file");
    const result = await execute({ cwd: file });
    assert.equal(result.content[0].text, `Folder not found: ${file}`);
    assert.equal(result.isError, true);
  });

  it("reports a path through a file as not found", async () => {
    const path = join(folder, "file", "sub");
    const result = await execute({ cwd: path });
    assert.equal(result.content[0].text, `Folder not found: ${path}`);
  });

  it("names the error of a folder it can't open", async () => {
    const loop = join(folder, "loop");
    const result = await execute({ cwd: loop });
    assert.equal(result.content[0].text, `Can't open folder ${loop}: ELOOP`);
    assert.equal(result.isError, true);
  });

  // Root may enter any folder.
  it("reports a folder it may not enter", { skip: process.getuid?.() === 0 }, async () => {
    const locked = join(folder, "locked");
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      const result = await execute({ cwd: locked });
      assert.equal(result.content[0].text, `Can't open folder ${locked}: EACCES`);
    } finally {
      await chmod(locked, 0o700);
    }
  });
});
