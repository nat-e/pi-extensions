import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { FakeModel } from "./fake-model.ts";
import { FakeHttpServer, makeSkill } from "./fake-server.ts";
import { configure, useFolders, writeJson } from "./harness.ts";

const PACKAGE = join(import.meta.dirname, "..");

describe("a real Pi", () => {
  const folders = useFolders();
  const model = new FakeModel("linear-triage", "references/labels.md");
  let models: unknown;
  let server: FakeHttpServer;

  /** Runs `pi --print` and returns what it prints. */
  const print = async (prompt: string): Promise<string> => {
    const args = ["--print", "--no-session", "--extension", PACKAGE, "--model", "fake/fake", prompt];
    const running = promisify(execFile)(join(PACKAGE, "node_modules/.bin/pi"), args, {
      cwd: folders.project,
      env: { ...process.env, PI_CODING_AGENT_DIR: folders.agent, PI_OFFLINE: "1" },
      timeout: 20_000,
    });
    running.child.stdin?.end();
    const { stdout, stderr } = await running;
    assert.equal(stderr, "");
    return stdout;
  };

  before(async () => {
    models = await model.start();
  });
  after(() => model.stop());
  beforeEach(async () => {
    server = await FakeHttpServer.start([
      makeSkill("triage", { body: "Use the labels.", files: { "references/labels.md": "bug, feature" } }),
    ]);
    configure(folders.agent, { linear: { url: server.url } });
    writeJson(join(folders.agent, "models.json"), models);
  });
  afterEach(() => server.stop());

  it("lets the model load a skill and read a supporting file", async () => {
    const output = await print("Triage this.");

    assert.match(output, /Use the labels\./);
    assert.match(output, /bug, feature/);
    assert.doesNotMatch(output, /NOT LOADED/);
  });

  it("loads a skill with /skill:<name>", async () => {
    const output = await print("/skill:linear-triage this issue");

    assert.match(output, /Use the labels\.[\s\S]*<\/skill>\n\nthis issue\nbug, feature/);
    assert.doesNotMatch(output, /NOT LOADED/);
  });

  it("says that a skill failed to load, instead of using its placeholder", async () => {
    server.skills[0].files["skill://triage/references/labels.md"] = "something else";
    const output = await print("/skill:linear-triage");

    assert.match(output, /was not loaded: one of its files isn't the one the server listed/);
    assert.doesNotMatch(output, /NOT LOADED/);
  });
});
