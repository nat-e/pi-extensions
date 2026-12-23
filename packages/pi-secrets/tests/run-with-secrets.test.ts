import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Agent } from "./harness.ts";

describe("run_with_secrets", () => {
  const agent = Agent.main();
  let folder: string;
  const execute = (params: Record<string, unknown>) => agent.call("run_with_secrets", { command: "pwd", ...params });

  before(async () => {
    folder = await mkdtemp(join(tmpdir(), "pi-secrets-"));
    await writeFile(join(folder, "file"), "");
    await symlink("loop", join(folder, "loop"));
  });
  after(async () => {
    agent.end();
    await rm(folder, { recursive: true, force: true });
  });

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

  it("reports a command that can't start, without the reason's details", async () => {
    const result = await execute({ command: "echo command-text\0" });

    assert.equal(result.content[0].text.trim(), "Exit code: 1\n\nThe command couldn't start (ERR_INVALID_ARG_VALUE).");
    assert.equal(result.isError, true);
  });

  describe("with a process that leaves its group and keeps the output open", () => {
    // Writes the process's ID to a file: killing the command's group doesn't stop it, so the test must.
    const command = "perl -e 'use POSIX; if (!fork) { POSIX::setsid(); print STDERR $$; sleep 5 }' 2>left; sleep 5";
    const isOpen = (resource: string) => resource === "ProcessWrap" || resource === "PipeWrap";
    const openHandles = () => process.getActiveResourcesInfo().filter(isOpen);
    let handlesBefore: string[];
    let start: number;

    beforeEach(() => {
      handlesBefore = openHandles();
      start = performance.now();
    });
    afterEach(async () => {
      const pid = Number(await readFile(join(folder, "left"), "utf8"));
      // An empty file gives 0, which would kill the test's own group.
      assert.ok(Number.isInteger(pid) && pid > 0, "the process wrote no ID");
      process.kill(pid);
      await rm(join(folder, "left"));
    });
    const assertStopped = async () => {
      assert.ok(performance.now() - start < 3000, "waited for the process");
      // The pipes close a few event loop turns later.
      await setTimeout(100);
      assert.deepEqual(openHandles(), handlesBefore);
    };

    it("stops at the timeout", async () => {
      const result = await execute({ command, cwd: folder, timeout_seconds: 1 });

      assert.equal(result.content[0].text, "Command timed out; partial output was withheld.");
      await assertStopped();
    });

    it("stops when aborted", async () => {
      const result = await agent.call("run_with_secrets", { command, cwd: folder }, AbortSignal.timeout(500));

      assert.equal(result.content[0].text, "Command aborted.");
      await assertStopped();
    });
  });
});
