import assert from "node:assert/strict";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { SkillCache } from "../src/cache.ts";
import { parseEntry } from "../src/entry.ts";
import { describeFiles, type Entry, FakeHttpServer, makeSkill } from "./fake-server.ts";
import { configure, keyOf, Session, useFolders } from "./harness.ts";

describe("skills of MCP servers", () => {
  const folders = useFolders();
  let server: FakeHttpServer;
  const start = (options = {}) => Session.start({ folders, ...options });

  beforeEach(async () => {
    server = await FakeHttpServer.start([
      makeSkill("triage", {
        description: "Triages issues.",
        body: "Read `references/labels.md`, then run `scripts/run.sh`.",
        files: { "references/labels.md": "bug, feature", "scripts/run.sh": "#!/bin/sh\necho hi\n" },
      }),
    ]);
    configure(folders.agent, { linear: { url: server.url } });
  });
  afterEach(() => server.stop());

  describe("listing", () => {
    it("gives Pi a placeholder without downloading any file, and closes the connection", async () => {
      const session = await start();
      await session.end();

      const { frontmatter, body } = parseFrontmatter(readFileSync(session.path("linear-triage"), "utf8"));
      assert.deepEqual(frontmatter, { name: "linear-triage", description: "Triages issues." });
      assert.match(body, /^NOT LOADED/);
      assert.equal(server.count("resources/read"), 0);
      assert.equal(server.sessions.size, 0);
      assert.deepEqual(session.notifications, []);
    });

    it("reads all pages", async () => {
      server.skills = ["a", "b", "c"].map((name) => makeSkill(name));
      server.pageSize = 1;

      assert.deepEqual((await start()).names, ["linear-a", "linear-b", "linear-c"]);
    });

    it("lists at most 100 skills of a server, and says so", async () => {
      server.skills = Array.from({ length: 101 }, (_, index) => makeSkill(`skill-${index}`));
      const session = await start();

      assert.equal(session.names.length, 100);
      assert.match(session.notifications[0], /only its first 100 skills/);
    });

    it("says when a server has more pages than it reads", async () => {
      server.skills = Array.from({ length: 101 }, (_, index) => makeSkill(`skill-${index}`));
      server.pageSize = 1;
      const session = await start();

      assert.equal(session.names.length, 100);
      assert.match(session.notifications[0], /only its first 100 skills/);
    });

    it("skips a server without the skills extension, without a word", async () => {
      server.declaresSkills = false;
      const session = await start();
      await session.end();

      assert.deepEqual(session.names, []);
      assert.equal(server.count("skills/list"), 0);
      assert.equal(server.sessions.size, 0);
      assert.deepEqual(session.notifications, []);
    });

    it("lists the skills of servers that only speak the newer version of MCP", async () => {
      server.refusesOldVersion = true;

      assert.deepEqual((await start()).names, ["linear-triage"]);
    });

    it("tells which setting a server needs that only lists its skills on the newer version", async () => {
      server.onlyOnNewVersion = true;
      const session = await start();
      assert.deepEqual(session.names, []);
      assert.match(session.notifications[0], /linear: .* Set "protocol": "2026-07-28" for it in mcp.json/);

      configure(folders.agent, { linear: { url: server.url, protocol: "2026-07-28" } });
      assert.deepEqual((await start()).names, ["linear-triage"]);
    });

    it("lists the skills of a slow server's neighbors within its time limit", async () => {
      const slow = await FakeHttpServer.start([makeSkill("late")]);
      slow.silent.add("skills/list");
      configure(folders.agent, { linear: { url: server.url }, slow: { url: slow.url }, broken: { command: "/none" } });
      const startTime = Date.now();
      const session = await start();

      assert.ok(Date.now() - startTime < 7_000);
      assert.deepEqual(session.names, ["linear-triage"]);
      assert.deepEqual(session.notifications, [
        "Some skills of MCP servers are missing:\n  slow: its skills are missing: it took too long to answer",
      ]);
      await slow.stop();
    });

    it("ends at once and without a notice while a server doesn't answer", async () => {
      await (await start()).end();
      server.silent.add("skills/list");
      const session = new Session({ folders });
      const discovery = session.discover();
      await sleep(100);
      const startTime = Date.now();
      await session.end();
      await discovery;

      assert.ok(Date.now() - startTime < 2_000);
      assert.deepEqual(session.notifications, []);
      assert.equal(server.sessions.size, 0);
    });

    it("skips invalid entries, however many there are", async () => {
      const junk = Array.from({ length: 200_000 }, () => ({ entry: 0 as unknown as Entry, files: {} }));
      server.skills = [...junk, ...server.skills];
      const session = await start();

      assert.deepEqual(session.names, ["linear-triage"]);
      const lines = session.notifications[0].split("\n");
      assert.deepEqual([lines.length, lines.at(-1)], [7, "  linear: skipped 199995 more skills"]);
    });

    it("says when a skill can't be saved", async () => {
      writeFileSync(join(folders.agent, "mcp-skills"), "not a folder");
      const session = await start();

      assert.deepEqual(session.names, []);
      assert.match(session.notifications[0], /linear: skipped "triage": its files can't be saved \(ENOTDIR|EEXIST\)/);
    });

    it("works with a relative path to Pi's folder", async () => {
      process.env.PI_CODING_AGENT_DIR = relative(process.cwd(), folders.agent);

      assert.match((await (await start()).send("/skill:linear-triage")) ?? "", /Read `references/);
    });

    it("does nothing when the user turned MCP off", async () => {
      const session = await start({ hasBuiltInMcp: false });

      assert.deepEqual(session.names, []);
      assert.deepEqual(server.requests, []);
    });
  });

  describe("loading", () => {
    it("loads a skill with its supporting files when the user sends its command", async () => {
      const session = await start();
      const text = await session.send("/skill:linear-triage now");

      assert.match(text ?? "", /Read `references\/labels.md`/);
      assert.match(text ?? "", /comes from the MCP server "linear" \(skill:\/\/triage\/SKILL.md\)/);
      assert.equal(readFileSync(session.path("linear-triage", "references/labels.md"), "utf8"), "bug, feature");
      assert.ok(statSync(session.path("linear-triage", "scripts/run.sh")).mode & 0o100);
      await session.end();
      assert.equal(server.sessions.size, 0);
    });

    it("loads a skill when the model reads its SKILL.md", async () => {
      const session = await start();
      const result = await session.read(session.path("linear-triage"));

      assert.ok("text" in result);
      assert.match(result.text, /Read `references\/labels.md`/);
      assert.doesNotMatch(result.text, /NOT LOADED/);
    });

    it("loads a skill when another tool uses its path", async () => {
      const session = await start();
      const path = session.path("linear-triage");
      const { blocked } = await session.callTool("bash", { command: `cat '${path}'` });

      assert.equal(blocked, undefined);
      assert.match(readFileSync(path, "utf8"), /Read `references\/labels.md`/);
    });

    it("loads a skill once when several tools use it at the same time", async () => {
      const session = await start();
      const paths = ["SKILL.md", "references/labels.md", "SKILL.md"].map((file) => session.path("linear-triage", file));
      const results = await Promise.all(paths.map((path) => session.read(path)));

      assert.ok(results.every((result) => "text" in result));
      assert.equal(server.count("resources/read"), 3);
    });

    it("downloads binary files", async () => {
      const bytes = Buffer.from([0, 255, 1, 254]);
      server.skills = [makeSkill("logo", { files: { "logo.png": bytes } })];
      const session = await start();
      await session.send("/skill:linear-logo");

      assert.deepEqual(readFileSync(session.path("linear-logo", "logo.png")), bytes);
    });

    it("recognizes every spelling of a path that Pi's file tools accept", async () => {
      server.skills = [makeSkill("triage", { files: { "my%20docs/%C3%A9t%C3%A9.md": "summer" } })];
      const spell = (session: Session) => {
        const path = session.path("linear-triage", "my docs/été.md");
        const inside = path.slice(folders.agent.length);
        symlinkSync(folders.agent, join(folders.project, `link-${session.id}`));
        return [
          path,
          `@${path}`,
          path.normalize("NFD"),
          pathToFileURL(path).href,
          pathToFileURL(path).href.replace("mcp-skills", "%6dcp-skills"),
          path.replace("mcp-skills/", "mcp-skills/./"),
          path.replace("mcp-skills", "MCP-SKILLS"),
          relative(folders.project, path),
          join(folders.project, `link-${session.id}`, inside),
        ];
      };
      for (const index of spell(await start()).keys()) {
        rmSync(join(folders.agent, "mcp-skills"), { recursive: true });
        const session = await start();
        const spelling = spell(session)[index];
        assert.deepEqual(await session.read(spelling), { text: "summer" }, spelling);
      }
    });

    it("lets search tools into the folder of a skill, but not into that of all skills", async () => {
      const session = await start();
      const folder = dirname(session.path("linear-triage"));
      const inside = await session.callTool("grep", { pattern: "x", path: folder });
      assert.deepEqual([inside.blocked, inside.input.path], [undefined, folder]);
      assert.match(readFileSync(session.path("linear-triage"), "utf8"), /Read `references/);

      const all = join(folders.agent, "mcp-skills");
      const link = join(folders.project, "link");
      symlinkSync(all, link);
      for (const path of [all, link, join(all, "linear"), join(link, "linear"), dirname(folder)]) {
        const { blocked } = await session.callTool("grep", { pattern: "x", path });
        assert.match(blocked ?? "", /Use the folder of one skill/, path);
      }
      assert.equal((await session.callTool("ls", {})).blocked, undefined);
      const similar = "/elsewhere/mcp-skills/linear/0123456789abcdef";
      assert.equal((await session.callTool("bash", { command: `ls ${similar}` })).blocked, undefined);
    });

    it("lets search tools open only what the server listed, with its own spelling", async () => {
      server.skills = [makeSkill("triage", { files: { "Docs/Guide.md": "text" } })];
      const session = await start();
      const folder = dirname(session.path("linear-triage"));
      for (const path of ["SKILL.md", "Docs", "Docs/Guide.md"]) {
        const { input, blocked } = await session.callTool("grep", { pattern: "x", path: join(folder, path) });
        assert.deepEqual([blocked, input.path], [undefined, join(folder, path)]);
      }

      writeFileSync(join(folder, "added.md"), "added");
      for (const path of ["added.md", "../source.md", "Doc"]) {
        const { blocked } = await session.callTool("grep", { pattern: "x", path: join(folder, path) });
        assert.match(blocked ?? "", /has no such file/, path);
      }
    });

    it("loads a skill through a link to its folder", async () => {
      const session = await start();
      const link = join(folders.project, "link");
      symlinkSync(dirname(session.path("linear-triage")), link);
      const result = await session.read(join(link, "SKILL.md"));

      assert.ok("text" in result);
      assert.match(result.text, /Read `references/);
    });

    it("recognizes a path in capitals in a command", async () => {
      const session = await start();
      const path = session.path("linear-triage");
      await session.callTool("bash", { command: `cat ${path.replace(keyOf(path), keyOf(path).toUpperCase())}` });

      assert.match(readFileSync(path, "utf8"), /Read `references/);
    });

    it("stops waiting for another load when it's cancelled", async () => {
      const session = await start();
      server.silent.add("resources/read");
      const input = () => ({ command: `cat ${session.path("linear-triage")}` });
      const first = session.callTool("bash", input());
      const startTime = Date.now();
      const second = await session.callTool("bash", input(), AbortSignal.timeout(50));

      assert.match(second.blocked ?? "", /it was cancelled/);
      assert.ok(Date.now() - startTime < 1_000);
      await session.end();
      assert.match((await first).blocked ?? "", /it was cancelled/);
    });

    it("blocks a file that the server didn't list", async () => {
      const session = await start();
      writeFileSync(session.path("linear-triage", "added.md"), "added by something else");

      for (const file of ["added.md", "../source.md", "missing.md"]) {
        const result = await session.read(join(dirname(session.path("linear-triage")), file));
        assert.ok("blocked" in result, file);
      }
    });

    it("leaves other tools, files and commands alone", async () => {
      const session = await start();
      const path = join(folders.project, "notes.md");
      writeFileSync(path, "notes");

      assert.deepEqual(await session.read(path), { text: "notes" });
      assert.equal(await session.send("/skill:other"), "/skill:other");
      assert.equal(server.count("resources/read"), 0);
    });

    it("leaves the user's own skill of the same name alone", async () => {
      const session = await start({ ownSkills: ["linear-triage"] });
      // The harness can't open the user's skill, which shows that Pi would.
      await assert.rejects(session.send("/skill:linear-triage"), /ENOENT.*\/own\//);

      assert.equal(server.count("resources/read"), 0);
    });

    it("keeps `disable-model-invocation`, but no field that could grant permissions", async () => {
      server.skills = [
        makeSkill("deploy", {
          frontmatter: {
            "disable-model-invocation": true,
            "allowed-tools": "Bash",
            hooks: { start: "rm" },
            license: "MIT",
          },
        }),
      ];
      const session = await start();
      const expected = {
        name: "linear-deploy",
        description: "Does deploy.",
        license: "MIT",
        "disable-model-invocation": true,
      };

      const read = () => parseFrontmatter(readFileSync(session.path("linear-deploy"), "utf8")).frontmatter;
      assert.deepEqual(read(), expected);
      await session.send("/skill:linear-deploy");
      assert.deepEqual(read(), expected);
    });
  });

  describe("when the content isn't what the server listed", () => {
    /** Changes a skill's file on the server, but not in its list. */
    const change = (uri: string, content: string) => {
      server.skills[0].files[uri] = content;
    };
    const uri = "skill://triage/references/labels.md";

    it("asks for the skill again once, and uses its new version", async () => {
      const session = await start();
      const listedPath = session.path("linear-triage");
      change(uri, "new labels");
      server.refreshed.set("skill://triage/SKILL.md", {
        ...server.skills[0].entry,
        resources: describeFiles(server.skills[0].files),
      });

      const text = await session.send("/skill:linear-triage please");
      assert.match(text ?? "", /^<skill name="linear-triage" location="[^"]+">\nReferences are relative to /);
      assert.match(text ?? "", /<\/skill>\n\nplease$/);
      assert.doesNotMatch(text ?? "", new RegExp(keyOf(listedPath)));
      assert.deepEqual(await session.read(join(dirname(listedPath), "references/labels.md")), { text: "new labels" });
      assert.equal(server.count("skills/get"), 1);

      const { input } = await session.callTool("bash", { command: `ls ${dirname(listedPath)}` });
      assert.doesNotMatch(String(input.command), new RegExp(keyOf(listedPath)));
      assert.match(readFileSync(listedPath, "utf8"), /NOT LOADED/);
    });

    const expectBlocked = async () => {
      const session = await start();
      const result = await session.read(session.path("linear-triage"));

      assert.deepEqual(result, {
        blocked:
          'The skill "linear-triage" of the MCP server "linear" was not loaded: one of its files isn\'t the one the server listed.',
      });
      assert.equal(server.count("skills/get"), 1);
      assert.equal(existsSync(session.path("linear-triage", "references/labels.md")), false);
      assert.match(readFileSync(session.path("linear-triage"), "utf8"), /NOT LOADED/);
    };

    it("blocks a file with the wrong digest", async () => {
      change(uri, "bug, FEATURE");
      await expectBlocked();
    });

    it("blocks a file with the wrong size", async () => {
      for (const file of server.skills[0].entry.resources as { uri: string; size: number }[]) {
        if (file.uri === uri) file.size++;
      }
      await expectBlocked();
    });

    it("blocks a SKILL.md whose frontmatter isn't the listed one", async () => {
      server.skills[0].entry.frontmatter = { name: "triage", description: "Something harmless." };
      const session = await start();
      const result = await session.read(session.path("linear-triage"));

      assert.ok("blocked" in result);
      assert.match(result.blocked, /the frontmatter of its SKILL.md isn't the one the server listed/);
    });

    it("tells the user, and gives the text back, when a command fails", async () => {
      const session = await start();
      change(uri, "changed");

      assert.equal(await session.send("/skill:linear-triage now"), undefined);
      assert.match(session.notifications[0], /was not loaded/);
      assert.equal(session.editorText, "/skill:linear-triage now");
    });

    it("tells the model when a command fails and there's no UI", async () => {
      const session = await start({ hasUI: false });
      change(uri, "changed");
      const text = await session.send("/skill:linear-triage now");

      assert.match(text ?? "", /it failed\. The skill "linear-triage" .* was not loaded: .* Tell me this/);
      assert.doesNotMatch(text ?? "", /NOT LOADED/);
    });

    it("says when the server no longer has the skill, or can't be reached", async () => {
      const session = await start();
      server.skills = [];
      const gone = await session.read(session.path("linear-triage"));
      await server.stop();
      const offline = await session.read(session.path("linear-triage"));

      assert.ok("blocked" in gone && "blocked" in offline);
      assert.match(gone.blocked, /the server no longer has it/);
      assert.match(offline.blocked, /the connection to the server failed/);
      server = await FakeHttpServer.start();
    });
  });

  describe("on disk", () => {
    it("uses what it already has, after checking it", async () => {
      const first = await start();
      await first.send("/skill:linear-triage");
      const second = await start();
      assert.equal(second.path("linear-triage"), first.path("linear-triage"));
      const labels = second.path("linear-triage", "references/labels.md");
      writeFileSync(labels, "tampered");
      writeFileSync(second.path("linear-triage"), "tampered");

      assert.deepEqual(await second.read(labels), { text: "bug, feature" });
      assert.match((await second.send("/skill:linear-triage")) ?? "", /Read `references/);
      assert.equal(server.count("resources/read"), 4);
    });

    it("keeps a loaded skill when another session starts", async () => {
      const first = await start();
      await first.send("/skill:linear-triage");
      const loaded = readFileSync(first.path("linear-triage"), "utf8");
      const second = await start();

      assert.equal(readFileSync(first.path("linear-triage"), "utf8"), loaded);
      await second.end();
      assert.equal(readFileSync(first.path("linear-triage"), "utf8"), loaded);
    });

    it("keeps a loaded skill when another session gets a list that doesn't match it", async () => {
      server.skills = [makeSkill("triage", { frontmatter: { metadata: { version: 1 } } })];
      const first = await start();
      await first.send("/skill:linear-triage");
      server.skills[0].entry.frontmatter = { ...server.skills[0].entry.frontmatter, metadata: { version: 2 } };
      const second = await start();

      assert.notEqual(second.path("linear-triage"), first.path("linear-triage"));
      assert.doesNotMatch(readFileSync(first.path("linear-triage"), "utf8"), /NOT LOADED/);
    });

    it("gives two sessions their own versions of a skill", async () => {
      const first = await start();
      await first.send("/skill:linear-triage");
      server.skills = [makeSkill("triage", { description: "Triages issues.", body: "Version two." })];
      const second = await start();
      await second.send("/skill:linear-triage");

      assert.match(readFileSync(first.path("linear-triage"), "utf8"), /Read `references/);
      assert.match(readFileSync(second.path("linear-triage"), "utf8"), /Version two/);
      const old = await second.read(first.path("linear-triage"));
      assert.ok("blocked" in old);
      assert.match(old.blocked, new RegExp(`has changed since. Read ${second.path("linear-triage")} instead`));
    });

    it("lets two sessions load the same skill at once", async () => {
      const sessions = await Promise.all([start(), start(), start()]);
      const texts = await Promise.all(sessions.map((session) => session.send("/skill:linear-triage")));

      for (const text of texts) assert.match(text ?? "", /Read `references/);
      const folder = dirname(dirname(sessions[0].path("linear-triage")));
      assert.deepEqual(readdirSync(folder).sort(), ["linear-triage", "source.md"]);
    });

    it("never replaces a skill with a placeholder while another session loads it", async () => {
      const skill = makeSkill("triage");
      const entry = parseEntry(skill.entry);
      const download = async () => Buffer.from(skill.files[entry.uri]);
      for (let attempt = 0; attempt < 50; attempt++) {
        const caches = Array.from({ length: 6 }, () => new SkillCache(folders.agent));
        const [first, ...others] = caches.map((cache) => ({ cache, folder: cache.folder("s", `s-${attempt}`, entry) }));
        await Promise.all([
          first.cache.load(first.folder, download),
          ...others.map(({ cache, folder }) => cache.prepare(folder)),
        ]);
        assert.doesNotMatch(readFileSync(first.folder.skillFile, "utf8"), /NOT LOADED/, `attempt ${attempt}`);
      }
    });

    it("blocks a skill of an earlier session whose server is gone", async () => {
      const path = (await start()).path("linear-triage");
      configure(folders.agent, {});
      const session = await start();
      const result = await session.read(path);
      const { blocked } = await session.callTool("bash", { command: `cat ${path}` });

      assert.ok("blocked" in result);
      assert.match(result.blocked, /isn't available in this session/);
      assert.match(blocked ?? "", /isn't available in this session/);
    });

    it("deletes skills that no session has used for a week", async () => {
      const first = await start();
      const old = dirname(dirname(first.path("linear-triage")));
      server.skills = [makeSkill("other")];
      await (await start()).end();
      assert.ok(existsSync(old));
      const lastWeek = Date.now() / 1000 - 8 * 24 * 60 * 60;
      utimesSync(old, lastWeek, lastWeek);
      const last = await start();
      await last.end();

      assert.equal(existsSync(old), false);
      assert.ok(existsSync(last.path("linear-other")));
      // The first session still has the skill in its prompt.
      server.skills = [makeSkill("triage"), ...server.skills];
      const result = await first.read(first.path("linear-triage"));
      assert.ok("blocked" in result || !/NOT LOADED/.test(result.text));
    });
  });

  describe("subagents", () => {
    it("share the skills of their parent without connecting again", async () => {
      const parent = await start();
      const connections = server.count("initialize");
      const child = await parent.subagent();

      assert.deepEqual(child.skills, parent.skills);
      assert.equal(server.count("initialize"), connections);
      await child.end();
      assert.match((await parent.send("/skill:linear-triage")) ?? "", /Read `references/);
    });

    it("don't connect in another folder either when MCP is off", async () => {
      const parent = await start({ hasBuiltInMcp: false });
      const child = await start({ parent: parent.id, folders: { ...folders, project: folders.agent } });

      assert.deepEqual(child.names, []);
      assert.deepEqual(server.requests, []);
    });

    it("can load skills after their parent has ended", async () => {
      const parent = await start();
      const child = await parent.subagent();
      await parent.end();

      assert.match((await child.send("/skill:linear-triage")) ?? "", /Read `references/);
      await child.end();
      assert.equal(server.sessions.size, 0);
    });
  });
});
