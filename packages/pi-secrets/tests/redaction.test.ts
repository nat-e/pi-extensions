import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Agent, type ToolResult } from "./harness.ts";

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

  it("hides values in details, however nested, and in object keys", async () => {
    await agent.load("TOKEN", "token-value");
    const structuredContent = { "token-value": ["a token-value"] };
    const nested = JSON.parse('{"__proto__": "token-value"}');

    const result = agent.finalResult({
      content: [{ type: "text", text: "Edited." }],
      details: { diff: "+ token-value", lines: 3, edits: [{ "token-value": null }, nested] },
      structuredContent,
      isError: false,
    });

    assert.deepEqual(result, {
      content: [{ type: "text", text: "Edited." }],
      details: {
        diff: "+ [secret:TOKEN]",
        lines: 3,
        edits: [{ "[secret:TOKEN]": null }, JSON.parse('{"__proto__": "[secret:TOKEN]"}')],
      },
      structuredContent: { "[secret:TOKEN]": ["a [secret:TOKEN]"] },
      isError: false,
    });
  });

  it("leaves other details alone", async () => {
    await agent.load("TOKEN", "token-value");
    const date = new Date();
    const files = new Map([["a", 1]]);
    const unchanged = { lines: ["b"] };

    const text = agent.finalResult({ content: [], details: "token-value", isError: false });
    const mixed = agent.finalResult({
      content: [],
      details: { diff: "token-value", date, files, unchanged },
      isError: false,
    });
    const clean = { date, files, unchanged, ratio: Number.NaN };

    assert.equal(text.details, "[secret:TOKEN]");
    const details = mixed.details as Record<string, unknown>;
    assert.equal(details.diff, "[secret:TOKEN]");
    assert.equal(details.date, date);
    assert.equal(details.files, files);
    assert.equal(details.unchanged, unchanged);
    assert.equal(agent.finalResult({ content: [], details: clean, isError: false }).details, clean);
  });

  it("leaves a result without content alone", async () => {
    await agent.load("TOKEN", "token-value");
    // An extension's untyped tool can return no content, which Pi accepts.
    const result = { details: { lines: 3 }, isError: false } as unknown as ToolResult;

    assert.deepEqual(agent.finalResult(result), result);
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
