import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Agent } from "./harness.ts";

describe("redaction", () => {
  let agent: Agent;
  beforeEach(() => {
    agent = Agent.main();
  });
  afterEach(() => {
    agent.end();
  });

  it("hides every value when one of them is large", async () => {
    const large = "x".repeat(40_000);
    await agent.load("TOKEN", "token-value");
    await agent.call("load_secrets", { command: "printf %040000d 0 | tr 0 x", format: "raw", name: "LARGE" });

    assert.equal(await agent.run('echo "$TOKEN $LARGE"'), "[secret:TOKEN] [secret:LARGE]");
    assert.equal(agent.seen(`token-value ${large}`), "[secret:TOKEN] [secret:LARGE]");
  });

  it("hides the longest value where several match", async () => {
    await agent.load("SHORT", "abcd");
    await agent.load("LONG", "abcdefgh");
    await agent.load("INNER", "cdef");

    assert.equal(agent.seen("abcdefgh abcdef cdefgh"), "[secret:LONG] [secret:SHORT]ef [secret:INNER]gh");
  });

  it("doesn't match a value inside another's placeholder", async () => {
    await agent.load("TOKEN", "token-value");
    await agent.load("WORD", "secret");

    assert.equal(agent.seen("token-value secret"), "[secret:TOKEN] [secret:WORD]");
  });

  it("hides thousands of values in a large output", async () => {
    const count = 5_000;
    const command = `i=0; while [ $i -lt ${count} ]; do echo "KEY_$i=shared-prefix-$i-end"; i=$((i+1)); done`;
    await agent.call("load_secrets", { command, format: "dotenv" });
    const filler = "some ordinary output ".repeat(100_000);

    assert.equal(
      agent.seen(`shared-prefix-4999-end ${filler}shared-prefix-0-end`),
      `[secret:KEY_4999] ${filler}[secret:KEY_0]`,
    );
  });

  it("withholds the whole result when redaction fails", async () => {
    await agent.load("TOKEN", "token-value");
    const structuredContent = {
      get broken() {
        throw new Error("token-value");
      },
    };

    const result = agent.finalResult({
      content: [{ type: "text", text: "token-value" }],
      details: { diff: "token-value" },
      structuredContent,
      isError: false,
    });

    const message = "The stored secrets couldn't be hidden, so this output was withheld.";
    assert.deepEqual(result, {
      content: [{ type: "text", text: message }],
      details: {},
      structuredContent: message,
      isError: true,
    });
  });
});
