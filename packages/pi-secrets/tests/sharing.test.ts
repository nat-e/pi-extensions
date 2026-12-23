import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, holds, Terminal } from "./harness.ts";

describe("sharing secrets with subagents", () => {
  it("lets a subagent use a secret its parent stored, and the reverse", async () => {
    const main = Agent.main();
    const sub = main.subagent();

    await main.load("DB_PASSWORD", "db-secret-1");
    await sub.load("API_KEY", "api-secret-2");

    assert.equal(await sub.run(holds("DB_PASSWORD", "db-secret-1")), "yes");
    assert.equal(await main.run(holds("API_KEY", "api-secret-2")), "yes");
    sub.end();
    main.end();
  });

  it("lets nested subagents share their parent's secrets", async () => {
    const main = Agent.main();
    const sub = main.subagent();
    const nested = sub.subagent();

    await nested.load("TOKEN", "nested-token");

    assert.equal(await main.run(holds("TOKEN", "nested-token")), "yes");
    nested.end();
    sub.end();
    main.end();
  });

  it("hides secrets stored by another agent, including replaced values", async () => {
    const main = Agent.main();
    const sub = main.subagent();

    await main.load("TOKEN", "first-value");
    await sub.load("TOKEN", "second-value");

    for (const agent of [main, sub]) {
      assert.equal(agent.seen("first-value second-value"), "[secret:TOKEN] [secret:TOKEN]");
    }
    assert.equal(await main.run("echo first-value"), "[secret:TOKEN]");
    sub.end();
    main.end();
  });

  it("keeps secrets after a subagent ends", async () => {
    const main = Agent.main();
    const sub = main.subagent();
    await sub.load("TOKEN", "sub-token");

    sub.end();

    assert.equal(await main.run(holds("TOKEN", "sub-token")), "yes");
    main.end();
  });

  it("erases secrets when the main session ends, but a running subagent keeps hiding them", async () => {
    const main = Agent.main();
    const sub = main.subagent();
    await main.load("TOKEN", "main-token");

    main.end();

    assert.equal(await sub.run('echo "[$TOKEN]"; echo main-token'), "[]\n[secret:TOKEN]");
    assert.equal(sub.seen("main-token"), "[secret:TOKEN]");
    sub.end();
  });

  it("keeps hiding values in a command that outlives both sessions", async () => {
    const main = Agent.main();
    const sub = main.subagent();
    await main.load("TOKEN", "main-token");

    const output = sub.run("sleep 0.2; echo main-token");
    main.end();
    sub.end();

    assert.equal(await output, "[secret:TOKEN]");
    assert.equal(sub.seen("main-token"), "[secret:TOKEN]");
    assert.equal(main.seen("main-token"), "[secret:TOKEN]");
  });

  it("says that load_secrets stored nothing once the main session ended", async () => {
    const main = Agent.main();
    const sub = main.subagent();
    main.end();

    for (const agent of [main, sub]) {
      const result = await agent.load("LATE", "late-value");
      assert.equal(result.content[0].text, "The main session has ended; nothing was stored.");
      assert.equal(result.isError, true);
      assert.equal(await agent.run('echo "[$LATE]"'), "[]");
    }
    sub.end();
  });

  // SDK sessions that never bind their extensions emit no session_start.
  it("works in a session that emitted no session_start", async () => {
    const agent = new Agent();

    assert.equal(agent.seen("some-token"), "some-token");
    await agent.load("TOKEN", "some-token");

    assert.equal(await agent.run(holds("TOKEN", "some-token")), "yes");
    assert.equal(agent.seen("some-token"), "[secret:TOKEN]");
    agent.end();
  });

  it("shares nothing between unrelated sessions", async () => {
    const main = Agent.main();
    await main.load("TOKEN", "main-token");
    const others = [
      Agent.main(),
      new Agent({ parent: "/sessions/main.jsonl" }).start(),
      new Agent({ parent: "not-in-this-process" }).start(),
    ];

    for (const other of others) {
      assert.equal(await other.run('echo "[$TOKEN]"'), "[]");
      assert.equal(other.seen("main-token"), "main-token");
      other.end();
    }
    main.end();
  });

  it("names the secrets load_secrets replaced with a different value", async () => {
    const main = Agent.main();
    const sub = main.subagent();
    await main.call("load_secrets", { command: "printf 'A=alpha-1\\nB=bravo-1'", format: "dotenv" });

    const result = await sub.call("load_secrets", { command: "printf 'A=alpha-2\\nB=bravo-1'", format: "dotenv" });

    assert.match(result.content[0].text, /Replaced earlier values: A\.$/);
    sub.end();
    main.end();
  });

  it("reports no replacement when a value stays the same", async () => {
    const main = Agent.main();

    await main.load("A", "alpha-1");
    const result = await main.load("A", "alpha-1");

    assert.doesNotMatch(result.content[0].text, /Replaced/);
    main.end();
  });

  it("shows a subagent's load_secrets errors to the user only", async () => {
    const terminal = new Terminal();
    const main = Agent.main({ terminal });
    const sub = main.subagent();

    const result = await sub.call("load_secrets", { command: "echo oops-secret >&2; exit 3", format: "json" });

    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0].text, /oops-secret/);
    assert.deepEqual(terminal.notifications, ["load_secrets: oops-secret"]);
    sub.end();
    main.end();
  });

  it("escapes control characters in load_secrets errors", async () => {
    const terminal = new Terminal();
    const main = Agent.main({ terminal });

    await main.call("load_secrets", { command: "printf 'a\\033]0;title\\007b\\nc' >&2; exit 3", format: "json" });

    assert.deepEqual(terminal.notifications, ["load_secrets: a\\x1b]0;title\\x07b\nc"]);
    main.end();
  });
});
