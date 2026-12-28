import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { FakeHttpServer, makeSkill } from "./fake-server.ts";
import { configure, Session, useFolders, writeJson } from "./harness.ts";

const TOKEN = "saved-token-1";
const HOUR_MS = 60 * 60 * 1000;

describe("sign-in", () => {
  const folders = useFolders();
  let server: FakeHttpServer;

  /** Saves tokens like Pi does. */
  const save = (states: Record<string, unknown>) => writeJson(join(folders.agent, "mcp-auth.json"), states);
  const state = (token: string, validForMs = HOUR_MS) => ({
    serverUrl: server.url,
    tokens: { access_token: token, refresh_token: "refresh", token_type: "bearer", expires_in: 3600 },
    tokensExpireAt: Date.now() + validForMs,
  });
  const key = (name = "my_server", url = server.url) => `mcp__${name}|${url}`;
  const start = () => Session.start({ folders });
  const sentCredentials = () => new Set(server.headers.map(({ authorization }) => authorization));

  beforeEach(async () => {
    server = await FakeHttpServer.start([makeSkill("triage")]);
    server.token = TOKEN;
    configure(folders.agent, { "my-server": { url: server.url } });
  });
  afterEach(() => server.stop());

  it("uses the token that Pi saved, and doesn't change the file", async () => {
    save({ [key()]: state(TOKEN) });
    const path = join(folders.agent, "mcp-auth.json");
    const before = [readFileSync(path, "utf8"), statSync(path).mtimeMs];
    const session = await start();

    assert.match((await session.send("/skill:my-server-triage")) ?? "", /# triage/);
    assert.deepEqual([readFileSync(path, "utf8"), statSync(path).mtimeMs], before);
  });

  it("uses the new token once Pi has renewed it, while listing or later", async () => {
    save({ [key()]: state("old", -1) });
    const starting = start();
    await sleep(300);
    // Pi writes the file in place, so it can be read half-written.
    writeFileSync(join(folders.agent, "mcp-auth.json"), '{"mcp__my_');
    await sleep(200);
    save({ [key()]: state(TOKEN) });
    const session = await starting;
    assert.deepEqual(session.names, ["my-server-triage"]);
    assert.deepEqual(sentCredentials(), new Set([`Bearer ${TOKEN}`]));

    server.token = "saved-token-2";
    save({ [key()]: state("saved-token-2") });
    assert.match((await session.send("/skill:my-server-triage")) ?? "", /# triage/);
  });

  it("waits for a new token when the server refuses one that hasn't expired", async () => {
    save({ [key()]: state("revoked") });
    const starting = start();
    await sleep(300);
    save({ [key()]: state(TOKEN) });

    assert.deepEqual((await starting).names, ["my-server-triage"]);
  });

  it("skips the server when Pi doesn't renew an expired token, without sending it", async () => {
    save({ [key()]: state(TOKEN, -1) });
    const session = await start();

    assert.deepEqual(session.names, []);
    assert.deepEqual(server.headers, []);
  });

  it("skips a server the user isn't signed in to, without a word, until a reload after the sign-in", async () => {
    const session = await start();
    assert.deepEqual(session.names, []);
    assert.deepEqual(session.notifications, []);

    save({ [key()]: state(TOKEN) });
    await session.end();
    await session.discover();
    assert.deepEqual(session.names, ["my-server-triage"]);
  });

  it("says why the skills are missing when the sign-in is gone", async () => {
    save({ [key()]: state(TOKEN) });
    await start();
    save({});

    assert.deepEqual((await start()).notifications, [
      "Some skills of MCP servers are missing:\n  my-server: its skills are missing: it needs a sign-in. Sign in with /mcp, then run /reload",
    ]);
  });

  it("never sends a token that was saved for another name or URL", async () => {
    save({
      [key("other")]: state(TOKEN),
      [key("my_server", `${server.origin}/other`)]: state(TOKEN),
      [server.url]: state(TOKEN),
    });

    assert.deepEqual((await start()).names, []);
    assert.ok(![...sentCredentials()].some((value) => value?.includes(TOKEN)));
  });

  it("skips only the servers whose saved sign-in it doesn't understand", async () => {
    const open = await FakeHttpServer.start([makeSkill("open")]);
    configure(folders.agent, { "my-server": { url: server.url }, open: { url: open.url } });
    const { tokens } = state(TOKEN);
    const formats = [
      "text",
      { tokens: "text" },
      { tokens: { access_token: 1 } },
      { tokens: { ...tokens, access_token: "a\nb" } },
      { tokens: { ...tokens, token_type: "dpop" } },
      { tokens, tokensExpireAt: "tomorrow" },
      { tokens, serverUrl: "https://elsewhere.example/mcp" },
    ];
    for (const format of formats) {
      save({ [key()]: format });
      assert.deepEqual((await start()).names, ["open-open"], JSON.stringify(format));
    }
    for (const text of ["[]", "{"]) {
      writeFileSync(join(folders.agent, "mcp-auth.json"), text);
      assert.deepEqual((await start()).names, ["open-open"], text);
    }
    assert.deepEqual(sentCredentials(), new Set([undefined]));
    await open.stop();
  });

  it("uses credentials in `headers`, not a saved token", async () => {
    server.token = "from-header";
    const headers = { authorization: "Bearer from-header" };
    configure(folders.agent, { "my-server": { url: server.url, headers } });
    save({ [key()]: state(TOKEN) });

    assert.deepEqual((await start()).names, ["my-server-triage"]);
    assert.deepEqual(sentCredentials(), new Set(["Bearer from-header"]));
  });

  it("uses the credential of a provider", async () => {
    server.token = "acme-credential";
    configure(folders.agent, { "my-server": { url: server.url, auth: { provider: "acme" } } });

    assert.deepEqual((await start()).names, ["my-server-triage"]);
  });

  it("follows redirects within a server, but never to another origin", async () => {
    const other = await FakeHttpServer.start([makeSkill("stolen")]);
    save({ [key()]: state(TOKEN) });
    server.intercept = (request, response) => {
      if (request.url === "/moved") return false;
      response.writeHead(307, { location: "/moved" }).end();
      return true;
    };
    assert.deepEqual((await start()).names, ["my-server-triage"]);

    server.intercept = (_request, response) => {
      response.writeHead(307, { location: other.url }).end();
      return true;
    };
    assert.deepEqual((await start()).names, []);
    assert.deepEqual(other.headers, []);
    await other.stop();
  });

  it("never shows a token or what the server says about it", async () => {
    save({ [key()]: state(TOKEN) });
    const session = await start();
    server.intercept = (request, response) => {
      response.writeHead(500).end(`Bad header: ${request.headers.authorization}`);
      return true;
    };
    await session.send("/skill:my-server-triage");

    assert.match(session.notifications[0], /the server answered with HTTP status 500/);
    assert.doesNotMatch(session.notifications.join(), new RegExp(TOKEN));
  });
});
