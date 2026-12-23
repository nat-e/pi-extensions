import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Agent, holds, Terminal } from "./harness.ts";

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
    const { text, isError } = await load({
      command: `printf '%s\\n' ${lines.map((line) => quote(line)).join(" ")}`,
      format: "dotenv",
    });

    assert.equal(isError, undefined);
    assert.match(text, /^Loaded \$A, \$D, \$E for .* Skipped: line 2 \(empty\), line 3 \(empty\)\.$/);
    assert.equal(await agent.run(`${holds("D", "padded==")}; ${holds("E", "ends-with=")}`), "yes\nyes");
  });

  // Such a value would change what later commands run, load or connect to.
  it("refuses the names of variables that change how commands run", async () => {
    const names = [
      ...["PATH", "BASH_ENV", "SHELLOPTS", "LD_PRELOAD", "GIT_SSH_COMMAND"],
      ...["NODE_OPTIONS", "PYTHONSTARTUP", "PERL5OPT", "RUBYOPT", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS"],
      ...["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED"],
      ...["SSL_CERT_FILE", "EDITOR", "PAGER", "npm_config_script_shell", "NPM_CONFIG_REGISTRY"],
    ];
    const result = await load({ command: `printf '%s=dummy-value\\n' ${names.join(" ")}`, format: "dotenv" });

    const skipped = names.map((name) => `${name} (invalid or reserved name)`).join(", ");
    assert.deepEqual(result, { text: `Nothing stored. Skipped: ${skipped}.`, isError: true });
  });

  it("accepts names that commonly hold credentials", async () => {
    const names = ["NPM_TOKEN", "NODE_AUTH_TOKEN", "PIP_INDEX_URL", "PROXY_PASSWORD", "user"];
    const { text } = await load({ command: `printf '%s=dummy-value\\n' ${names.join(" ")}`, format: "dotenv" });

    assert.ok(text.startsWith(`Loaded ${names.map((name) => `$${name}`).join(", ")} for`), text);
    assert.doesNotMatch(text, /Skipped/);
  });

  it("escapes control characters in the errors it shows the user", async () => {
    const terminal = new Terminal();
    const main = Agent.main({ terminal });

    await main.call("load_secrets", { command: "printf 'a\\033]0;title\\007b\\nc' >&2; exit 3", format: "json" });

    assert.deepEqual(terminal.notifications, ["load_secrets: a\\x1b]0;title\\x07b\nc"]);
    main.end();
  });
});

function quote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}
