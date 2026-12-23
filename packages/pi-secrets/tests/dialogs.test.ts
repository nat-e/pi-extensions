import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { Agent, holds, recordCopies, Terminal } from "./harness.ts";

describe("secret dialogs", () => {
  let clipboard: ReturnType<typeof recordCopies>;
  let terminal: Terminal;
  let main: Agent;
  const started: Agent[] = [];
  const subagent = () => {
    const agent = main.subagent();
    started.push(agent);
    return agent;
  };
  const ask = (agent: Agent, name: string, signal?: AbortSignal) =>
    agent.call("ask_secret", { name, reason: `for ${name}` }, signal);

  before(() => {
    clipboard = recordCopies();
  });
  after(() => {
    clipboard.restore();
  });
  beforeEach(() => {
    terminal = new Terminal();
    main = Agent.main({ terminal });
  });
  afterEach(() => {
    for (const agent of started.splice(0)) agent.end();
    main.end();
    clipboard.copies.length = 0;
  });

  it("opens a subagent's ask_secret in the main session's terminal", async () => {
    const sub = subagent();

    const asked = ask(sub, "API_KEY");
    const dialog = await terminal.opened(1);
    assert.match(dialog.text(), /API_KEY\s*│\n│\s+Requested by a subagent\s*│\n│\s+for API_KEY/);
    dialog.submit("typed-secret");
    const result = await asked;

    assert.match(result.content[0].text, /^API_KEY is available to run_with_secrets as \$API_KEY\./);
    assert.doesNotMatch(result.content[0].text, /typed-secret/);
    assert.equal(await main.run(holds("API_KEY", "typed-secret")), "yes");
  });

  it("doesn't label the main session's own dialogs", async () => {
    const asked = ask(main, "API_KEY");
    const dialog = await terminal.opened(1);
    const text = dialog.text();
    dialog.submit();
    await asked;

    assert.doesNotMatch(text, /subagent/);
  });

  it("opens dialogs one after another, skipping those whose agent stopped", async () => {
    const [first, second, third] = [subagent(), subagent(), subagent()];
    const stop = new AbortController();

    const answers = [ask(first, "FIRST"), ask(second, "SECOND", stop.signal), ask(third, "THIRD")];
    const firstDialog = await terminal.opened(1);
    await setImmediate();
    assert.equal(terminal.open().length, 1);
    stop.abort();
    firstDialog.submit("first-value");
    const thirdDialog = await terminal.opened(2);
    assert.match(thirdDialog.text(), /THIRD/);
    thirdDialog.submit("third-value");
    const [, secondResult] = await Promise.all(answers);

    assert.equal(secondResult.content[0].text, "Cancelled. No secret stored.");
    assert.equal(terminal.dialogs.length, 2);
    assert.equal(await main.run(`${holds("FIRST", "first-value")}; ${holds("THIRD", "third-value")}`), "yes\nyes");
  });

  it("keeps opening dialogs after one fails", async () => {
    const sub = subagent();
    const custom = terminal.ui.custom;
    terminal.ui.custom = () => Promise.reject(new Error("render failed"));

    await assert.rejects(ask(sub, "FIRST"), /render failed/);
    terminal.ui.custom = custom;
    const asked = ask(sub, "SECOND");
    (await terminal.opened(1)).submit("second-value");

    assert.match((await asked).content[0].text, /^SECOND is available/);
  });

  it("closes an open dialog when its agent stops, storing nothing", async () => {
    const sub = subagent();
    const stop = new AbortController();

    const asked = ask(sub, "API_KEY", stop.signal);
    const dialog = await terminal.opened(1);
    stop.abort();
    await dialog.closed;

    assert.equal((await asked).content[0].text, "Cancelled. No secret stored.");
    assert.equal(await main.run('echo "[$API_KEY]"'), "[]");
  });

  it("closes an open dialog when the main session ends", async () => {
    const sub = subagent();

    const asked = ask(sub, "API_KEY");
    const dialog = await terminal.opened(1);
    main.end();
    await dialog.closed;

    assert.equal((await asked).content[0].text, "Cancelled. No secret stored.");
    assert.equal(await sub.run('echo "[$API_KEY]"'), "[]");
  });

  it("cancels a dialog Pi removed without an answer, and opens the next", async () => {
    const sub = subagent();

    const removed = ask(sub, "FIRST");
    const next = ask(sub, "SECOND");
    (await terminal.opened(1)).remove();
    (await terminal.opened(2)).submit("second-value");

    assert.equal((await removed).content[0].text, "Cancelled. No secret stored.");
    assert.match((await next).content[0].text, /^SECOND is available/);
  });

  it("says that nothing was stored when the main session ends as a dialog is answered", async () => {
    const sub = subagent();

    const asked = ask(sub, "API_KEY");
    (await terminal.opened(1)).submit("typed-secret");
    main.end();
    const askResult = await asked;

    terminal = new Terminal();
    main = Agent.main({ terminal });
    const shown = subagent().call("show_secret", { name: "TOKEN", reason: "to paste it", command: "echo new-value" });
    (await terminal.opened(1)).submit();
    main.end();
    const showResult = await shown;

    for (const result of [askResult, showResult]) {
      assert.equal(result.content[0].text, "The main session has ended; nothing was stored.");
      assert.equal(result.isError, true);
    }
  });

  it("copies a waiting show_secret only once its dialog opens", async () => {
    const sub = subagent();
    await main.load("TOKEN", "token-value");

    const asked = ask(main, "OTHER");
    const askDialog = await terminal.opened(1);
    const shown = sub.call("show_secret", { name: "TOKEN", reason: "to paste it" });
    await setTimeout(20);
    assert.deepEqual(clipboard.copies, []);
    askDialog.submit("other-value");
    const showDialog = await terminal.opened(2);

    assert.deepEqual(clipboard.copies, ["token-value"]);
    assert.match(showDialog.text(), /Requested by a subagent/);
    showDialog.submit();
    await asked;
    assert.match((await shown).content[0].text, /^TOKEN was shown privately\./);
  });

  it("reports a value replaced by show_secret or ask_secret", async () => {
    const sub = subagent();
    await main.load("TOKEN", "old-value");

    const shown = sub.call("show_secret", { name: "TOKEN", reason: "new one", command: "echo new-value" });
    (await terminal.opened(1)).submit();
    const asked = ask(sub, "TOKEN");
    (await terminal.opened(2)).submit("new-value");

    assert.match((await shown).content[0].text, /as \$TOKEN, replacing its earlier value\./);
    assert.doesNotMatch((await asked).content[0].text, /replacing/);
  });

  it("refuses the name of a variable that changes how commands run", async () => {
    const asked = await ask(main, "NODE_OPTIONS");

    assert.equal(
      asked.content[0].text,
      "This variable changes how commands run or connect; choose another secret name.",
    );
    assert.equal(asked.isError, true);
    assert.deepEqual(terminal.dialogs, []);
  });

  it("shows a value with a null byte, but doesn't store it", async () => {
    const command = "printf 'topsecret\\0value123'";
    const shown = main.call("show_secret", { name: "BIN", reason: "to read it", command });
    const dialog = await terminal.opened(1);
    assert.match(dialog.text(), /topsecret\\x00value123/);
    dialog.submit();

    assert.equal(
      (await shown).content[0].text,
      "BIN was shown privately but not stored, because it contains a null byte. Its value was not returned to the assistant.",
    );
    assert.equal(await main.run('echo "[$BIN]"'), "[]");
  });
});

describe("secret dialogs without a terminal", () => {
  let folder: string;
  before(async () => {
    folder = await mkdtemp(join(tmpdir(), "pi-secrets-"));
  });
  after(() => rm(folder, { recursive: true, force: true }));

  for (const mode of ["print", "rpc"] as const) {
    it(`fail in ${mode} mode, without running show_secret's command`, async () => {
      // RPC mode has a UI, but it can't show these dialogs.
      const main = Agent.main({ mode, terminal: mode === "rpc" ? new Terminal() : undefined, cwd: folder });
      const sub = main.subagent();
      const marker = join(folder, `${mode}-ran`);

      for (const agent of [main, sub]) {
        const asked = await agent.call("ask_secret", { name: "API_KEY", reason: "test" });
        const shown = await agent.call("show_secret", { name: "TOKEN", reason: "test", command: `touch ${marker}` });
        for (const result of [asked, shown]) {
          assert.deepEqual(result.content, [
            { type: "text", text: "Secret dialogs require an interactive Pi session." },
          ]);
          assert.equal(result.isError, true);
        }
      }

      assert.equal(existsSync(marker), false);
      sub.end();
      main.end();
    });
  }
});
