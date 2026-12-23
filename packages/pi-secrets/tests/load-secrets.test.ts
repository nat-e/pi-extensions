import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Agent } from "./harness.ts";

describe("load_secrets", () => {
  let agent: Agent;
  beforeEach(() => {
    agent = Agent.main();
  });
  afterEach(() => {
    agent.end();
  });
  const load = async (params: Record<string, unknown>) => {
    const result = await agent.call("load_secrets", params);
    return { text: result.content[0].text, isError: result.isError };
  };

  it("refuses a raw value with a null byte", async () => {
    const result = await load({ command: "printf 'topsecret\\0value123'", format: "raw", name: "BIN" });

    assert.deepEqual(result, { text: "Nothing stored. Skipped: BIN (contains a null byte).", isError: true });
    assert.equal(await agent.run('echo "[$BIN]"'), "[]");
  });

  for (const { format, command } of [
    { format: "json", command: `printf '%s' '{"bin":"topsecret\\u0000value123","ok":"other-value"}'` },
    { format: "dotenv", command: "printf 'BIN=topsecret\\0value123\\nOK=other-value\\n'" },
  ]) {
    it(`skips a ${format} value with a null byte and loads the others`, async () => {
      const { text } = await load({ command, format });

      assert.match(text, /^Loaded \$OK for run_with_secrets\./);
      assert.match(text, /Skipped: BIN \(contains a null byte\)\.$/);
      assert.equal(await agent.run('echo "[$BIN]"'), "[]");
    });
  }
});
