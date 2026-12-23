import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Agent, holds } from "./harness.ts";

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

  // Base64 ends in =, so a bare value can look like a dotenv line, with the secret as its name.
  describe("given a base64 value as dotenv", () => {
    for (const { line, prefix } of [
      { line: "c2VjcmV0dmFsdWU=" },
      { line: "  c2VjcmV0dmFsdWU=  " },
      { line: "c2VjcmV0dmFsdWU=", prefix: "DB" },
    ]) {
      it(`names only the line of "${line}"${prefix ? ` with prefix ${prefix}` : ""}`, async () => {
        const result = await load({ command: `printf '# note\\n\\n%s\\n' '${line}'`, format: "dotenv", prefix });

        assert.deepEqual(result, { text: "Nothing stored. Skipped: line 3 (empty).", isError: true });
      });
    }

    for (const line of ["c2VjcmV0dmFsdWUx==", "c2VjcmV0dmFsdWUx = = "]) {
      it(`refuses "${line}"`, async () => {
        const result = await load({ command: `printf '%s\\n' '${line}'`, format: "dotenv" });

        assert.deepEqual(result, { text: "Line 1 is not KEY=VALUE. Nothing was stored.", isError: true });
      });
    }
  });

  it("loads a dotenv file with empty entries", async () => {
    const lines = ["A=alpha-value", "B=", `C=""`, "export D='padded=='", "E=ends-with="];
    const { text, isError } = await load({ command: `printf '%s\\n' ${lines.map(quote).join(" ")}`, format: "dotenv" });

    assert.equal(isError, undefined);
    assert.match(text, /^Loaded \$A, \$D, \$E for .* Skipped: line 2 \(empty\), line 3 \(empty\)\.$/);
    assert.equal(await agent.run(`${holds("D", "padded==")}; ${holds("E", "ends-with=")}`), "yes\nyes");
  });
});

function quote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}
