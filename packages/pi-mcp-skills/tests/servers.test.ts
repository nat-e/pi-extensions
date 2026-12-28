// biome-ignore-all lint/suspicious/noTemplateCurlyInString: These are references in the format of `mcp.json`.

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { expandHome } from "../src/paths.ts";
import { readServers, resolveValues, type ServerSources } from "../src/servers.ts";
import { configure, Session, useFolders, writeJson } from "./harness.ts";

const URL_A = "https://a.example/mcp";
const URL_B = "https://b.example/mcp";

describe("readServers", () => {
  const folders = useFolders();
  const read = (options: { projectTrusted?: boolean; registered?: ServerSources["registered"] } = {}) =>
    readServers({ agentDir: folders.agent, cwd: folders.project, projectTrusted: true, registered: [], ...options });
  const urls = (options?: Parameters<typeof read>[0]) =>
    Object.fromEntries(
      read(options).map((server) => [server.name, server.kind === "http" ? server.config.url : "stdio"]),
    );
  const configureProject = (servers: Record<string, unknown>) => configure(join(folders.project, ".pi"), servers);

  it("prefers the project's servers to the user's, and both to those of extensions", () => {
    configure(folders.agent, { one: { url: URL_A }, two: { url: URL_A } });
    configureProject({ two: { url: URL_B }, three: { command: "x" } });
    const registered = ["one", "three", "four"].map((name) => ({ name, config: { url: "https://x.example/" } }));

    const expected = { one: URL_A, two: URL_B, three: "stdio", four: "https://x.example/" };
    assert.deepEqual(urls({ registered }), expected);
  });

  it("ignores a project that the user doesn't trust", () => {
    configure(folders.agent, { one: { url: URL_A } });
    configureProject({ one: { enabled: false }, two: { url: URL_B } });

    assert.deepEqual(urls({ projectTrusted: false }), { one: URL_A });
    assert.deepEqual(urls(), { two: URL_B });
  });

  it("lets a project turn a server on or off, but not change it", () => {
    configure(folders.agent, { on: { url: URL_A, enabled: false }, off: { url: URL_A }, same: { url: URL_A } });
    configureProject({ on: { enabled: true }, off: { enabled: false }, same: { headers: { a: "b" } }, none: {} });

    assert.deepEqual(urls(), { on: URL_A, same: URL_A });
    assert.deepEqual(read().find(({ name }) => name === "same")?.config, { url: URL_A });
  });

  it("doesn't use a disabled server's registration instead", () => {
    configure(folders.agent, { "my-server": { url: URL_A, enabled: false } });

    assert.deepEqual(urls({ registered: [{ name: "my_server", config: { url: URL_B } }] }), {});
  });

  it("skips invalid servers and names that only differ in `-` and `_`", () => {
    const servers = {
      "a-b": { url: URL_A },
      a_b: { url: URL_B },
      "../x": { url: URL_A },
      sse: { type: "sse", url: URL_A },
      ftp: { url: "ftp://a.example" },
      none: {},
      text: "x",
    };
    configure(folders.agent, servers);

    assert.deepEqual(urls(), { "a-b": URL_A });
    writeFileSync(join(folders.agent, "mcp.json"), "{");
    assert.deepEqual(urls(), {});
  });

  it("sends a provider's credential only where the user's own configuration says, and never unencrypted", () => {
    const auth = { provider: "acme" };
    const remote = { url: "http://a.example/mcp", auth };
    configure(folders.agent, { good: { url: URL_A, auth }, local: { url: "http://localhost:1/", auth }, remote });
    configureProject({ project: { url: URL_B, auth } });

    assert.deepEqual(Object.keys(urls()), ["good", "local"]);
  });
});

describe("resolveValues", () => {
  const resolve = (value: string) => resolveValues({ Field: value }, AbortSignal.timeout(5_000));

  it("replaces variables and runs commands like Pi", async () => {
    process.env.TEST_VALUE = "value";
    const cases = {
      "Bearer ${TEST_VALUE}": "Bearer value",
      "$TEST_VALUE.": "value.",
      "$$TEST_VALUE $! ${1}": "$TEST_VALUE ! ${1}",
      "costs $5": "costs $5",
      "${a-$TEST_VALUE}": "${a-$TEST_VALUE}",
      "${TEST_VALUE": "${TEST_VALUE",
      "!echo Bearer $TEST_VALUE": "Bearer value",
    };
    for (const [value, expected] of Object.entries(cases)) {
      assert.deepEqual(await resolve(value), { Field: expected }, value);
    }
    delete process.env.TEST_VALUE;
  });

  it("names only the field when there is no value", async () => {
    for (const value of ["secret-${NOT_SET_ANYWHERE}", "!echo secret; exit 1", "!true"]) {
      await assert.rejects(resolve(value), { message: "the value of Field in its configuration can't be resolved" });
    }
  });
});

describe("expandHome", () => {
  it("replaces only a leading `~`", () => {
    assert.equal(expandHome("~"), homedir());
    assert.equal(expandHome("~/x"), join(homedir(), "x"));
    assert.equal(expandHome("a/~/x"), "a/~/x");
    assert.equal(expandHome("~user/x"), "~user/x");
  });
});

describe("local servers", () => {
  const folders = useFolders();

  it("run only while their skills are listed or loaded", async () => {
    const log = join(folders.project, "server.log");
    process.env.TEST_VALUE = "setting";
    configure(folders.agent, {
      local: {
        command: process.execPath,
        args: [join(import.meta.dirname, "stdio-server.ts"), "server.log"],
        cwd: ".",
        env: { FAKE_SETTING: "${TEST_VALUE}" },
      },
    });
    const session = await Session.start({ folders });
    assert.deepEqual(session.names, ["local-local"]);
    const child = await session.subagent();
    assert.match((await child.send("/skill:local-local")) ?? "", /Local instructions/);
    await session.send("/skill:local-local");
    await session.end();

    assert.equal(readFileSync(log, "utf8"), "start setting\nend\n".repeat(2));
    delete process.env.TEST_VALUE;
  });

  it("don't run for a project that the user doesn't trust", async () => {
    const log = join(folders.project, "server.log");
    const args = [join(import.meta.dirname, "stdio-server.ts"), log];
    writeJson(join(folders.project, ".pi", "mcp.json"), { mcpServers: { local: { command: process.execPath, args } } });
    const session = await Session.start({ folders, trusted: false });

    assert.deepEqual(session.names, []);
    assert.equal(existsSync(log), false);
  });
});
