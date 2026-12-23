import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Agent, type ToolResult } from "./harness.ts";

const WITHHELD = "The stored secrets couldn't be hidden, so this output was withheld.";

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

  // run_with_secrets hides values in its output, then the tool_result handler sees that output again.
  it("keeps the placeholders of an output it already redacted", async () => {
    await agent.load("DB_ENGINE", "POSTGRES");
    await agent.load("WORD", "secret");
    await agent.load("POSTGRES_PASSWORD", "dummy-db-pass-1234");

    assert.equal(
      await agent.run('echo "$POSTGRES_PASSWORD $WORD $DB_ENGINE"'),
      "[secret:POSTGRES_PASSWORD] [secret:WORD] [secret:DB_ENGINE]",
    );
  });

  it("keeps a placeholder after another secret gets the same value", async () => {
    await agent.load("FIRST", "same-value");
    await agent.load("WORD", "secret");
    const output = agent.seen("same-value");
    await agent.load("SECOND", "same-value");

    assert.equal(agent.seen(output), "[secret:FIRST]");
  });

  it("hides a value that looks like another's placeholder", async () => {
    await agent.load("ODD", "[secret:TOKEN]");
    await agent.load("TOKEN", "token-value");

    assert.equal(agent.seen("[secret:TOKEN]"), "[secret:ODD]");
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

  // Pi saves the details as JSON, which can turn any object into text.
  describe("hides values in the saved form of", () => {
    class Diff {
      readonly diff = "+ token-value";
    }
    for (const { name, details, saved } of [
      { name: "a class instance", details: new Diff(), saved: { diff: "+ [secret:TOKEN]" } },
      { name: "a nested instance", details: { edits: [new Diff()] }, saved: { edits: [{ diff: "+ [secret:TOKEN]" }] } },
      {
        name: "a URL",
        details: new URL("https://user:token-value@example.com/"),
        saved: "https://user:[secret:TOKEN]@example.com/",
      },
      {
        name: "an error with fields",
        details: Object.assign(new Error("failed"), { stdout: "token-value", code: 1 }),
        saved: { stdout: "[secret:TOKEN]", code: 1 },
      },
      { name: "a String object", details: Object("token-value"), saved: "[secret:TOKEN]" },
      {
        name: "a plain object with toJSON",
        details: { toJSON: () => ({ text: "token-value" }) },
        saved: { text: "[secret:TOKEN]" },
      },
    ]) {
      it(name, async () => {
        await agent.load("TOKEN", "token-value");

        const result = agent.finalResult({ content: [], details, isError: false });

        assert.deepEqual(JSON.parse(JSON.stringify(result.details)), saved);
      });
    }
  });

  it("withholds details that can't be saved as JSON", async () => {
    await agent.load("TOKEN", "token-value");
    class Node {
      readonly text = "token-value";
      readonly self = this;
    }

    const result = agent.finalResult({ content: [], details: new Node(), isError: false });

    assert.deepEqual(result.details, {});
    assert.equal(result.isError, true);
  });

  it("leaves every result alone when the only secret is too short to hide", async () => {
    await agent.load("PIN", "123");
    class Node {
      readonly self = this;
    }
    const result = { content: [], details: new Node(), isError: false };

    assert.deepEqual(agent.finalResult(result), result);
  });

  it("leaves other details alone", async () => {
    await agent.load("TOKEN", "token-value");
    const date = new Date();
    const files = new Map([["a", 1]]);
    const bytes = Buffer.from("token-value");
    const unsaved = { toJSON: () => undefined };
    const unchanged = { lines: ["b"] };

    const text = agent.finalResult({ content: [], details: "token-value", isError: false });
    const mixed = agent.finalResult({
      content: [],
      details: { diff: "token-value", date, files, bytes, unsaved, unchanged },
      isError: false,
    });
    const clean = { date, files, bytes, unsaved, unchanged, ratio: Number.NaN };

    assert.equal(text.details, "[secret:TOKEN]");
    const details = mixed.details as Record<string, unknown>;
    assert.equal(details.diff, "[secret:TOKEN]");
    assert.equal(details.date, date);
    assert.equal(details.files, files);
    assert.equal(details.bytes, bytes);
    assert.equal(details.unsaved, unsaved);
    assert.equal(details.unchanged, unchanged);
    assert.equal(agent.finalResult({ content: [], details: clean, isError: false }).details, clean);
  });

  it("leaves a result without content alone", async () => {
    await agent.load("TOKEN", "token-value");
    // An extension's untyped tool can return no content, which Pi accepts.
    const result = { details: { lines: 3 }, isError: false } as unknown as ToolResult;

    assert.deepEqual(agent.finalResult(result), result);
  });

  it("adds no content to a result without any when it hides its details", async () => {
    await agent.load("TOKEN", "token-value");
    const result = { details: "token-value", isError: false } as unknown as ToolResult;

    assert.deepEqual(agent.finalResult(result), { details: "[secret:TOKEN]", isError: false });
  });

  for (const content of [null, "token-value"]) {
    it(`withholds a result whose content is ${JSON.stringify(content)}`, async () => {
      await agent.load("TOKEN", "token-value");

      const result = agent.finalResult({ content, details: {}, isError: false } as unknown as ToolResult);

      assert.deepEqual(result, { content: [{ type: "text", text: WITHHELD }], details: {}, isError: true });
    });
  }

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

    assert.deepEqual(result, {
      content: [{ type: "text", text: WITHHELD }],
      details: {},
      structuredContent: WITHHELD,
      isError: true,
    });
  });
});
