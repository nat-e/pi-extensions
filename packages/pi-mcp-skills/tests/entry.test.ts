import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEntry, readInstructions } from "../src/entry.ts";
import { assignNames } from "../src/names.ts";
import { type Entry, makeSkill, type SkillOptions } from "./fake-server.ts";

const DIGEST = `sha256:${"0".repeat(64)}`;

function entry(name: string, options?: SkillOptions): Entry {
  return makeSkill(name, options).entry;
}

/** An entry with these files besides its SKILL.md. */
function withFiles(...files: unknown[]): Entry {
  const valid = entry("skill");
  return { ...valid, resources: [...(valid.resources as unknown[]), ...files] };
}

function file(path: string, size: unknown = 1, digest: unknown = DIGEST): unknown {
  return { uri: `skill://skill/${path}`, digest, size };
}

describe("parseEntry", () => {
  it("accepts valid skills, with any scheme and with escapes in paths", () => {
    const github = { ...entry("refunds"), uri: "github://owner/repo/skills/refunds/SKILL.md" };
    github.resources = [{ uri: github.uri, digest: DIGEST, size: 0 }];

    assert.equal(parseEntry(github).skillPath, "owner/repo/skills/refunds");
    const files = parseEntry(withFiles(file("my%20docs/%C3%A9t%C3%A9.md"), file(".hidden/[id].ts"))).files;
    assert.deepEqual(
      files.map(({ path }) => path),
      ["SKILL.md", "my docs/été.md", ".hidden/[id].ts"],
    );
  });

  it("refuses paths that could lead out of the skill's folder or stand for another file", () => {
    const unsafe = [
      ["..", "../x", "a/../../x", "./x", "a//x", "/etc/passwd", "a/", ""],
      ["%2e%2e/x", "..%2fx", "a%2F..%2F..%2Fx", "..%5cx", "..\\x", "C:/x", "x:stream", "%00", "a%0Ab", "%zz"],
      ["nul", "a/CON.txt", "x.", "x%20", "a%E2%80%AEb", "a?b", "a".repeat(300), `${"a/".repeat(300)}b`],
    ].flat();
    for (const path of unsafe) assert.throws(() => parseEntry(withFiles(file(path))), /unsafe path/, path);

    const outside = { uri: "skill://other/x.md", digest: DIGEST, size: 1 };
    assert.throws(() => parseEntry(withFiles(outside)), /unsafe path/);
    const sibling = { uri: "skill://skill-2/x.md", digest: DIGEST, size: 1 };
    assert.throws(() => parseEntry(withFiles(sibling)), /unsafe path/);
  });

  it("refuses files that would replace each other on disk", () => {
    assert.throws(() => parseEntry(withFiles(file("a.md"), file("A.md"))), /same path/);
    assert.throws(() => parseEntry(withFiles(file("a.md"), file("%61.md"))), /same path/);
    assert.throws(() => parseEntry(withFiles(file("skill.md"))), /same path/);
    assert.throws(() => parseEntry(withFiles(file("a"), file("a/b"))), /also a folder/);
  });

  it("refuses invalid file lists", () => {
    const cases: [unknown, RegExp][] = [
      ["dynamic", /generated/],
      [undefined, /no list of files/],
      [[], /has no SKILL.md/],
      [[null], /invalid/],
    ];
    for (const [resources, message] of cases) {
      assert.throws(() => parseEntry({ ...entry("skill"), resources }), message);
    }
    assert.throws(() => parseEntry(withFiles(file("a", 1, "sha256:ABC"))), /no valid digest/);
    assert.throws(() => parseEntry(withFiles(file("a", 1, null))), /no valid digest/);
    for (const size of [-1, 1.5, "1", null]) {
      assert.throws(() => parseEntry(withFiles(file("a", size))), /no valid size/);
    }
  });

  it("limits the number and the size of files", () => {
    const many = Array.from({ length: 511 }, (_, index) => file(`${index}.md`));
    assert.equal(parseEntry(withFiles(...many)).files.length, 512);
    assert.throws(() => parseEntry(withFiles(...many, file("one-more.md"))), /more than 512 files/);
    assert.throws(() => parseEntry(withFiles(file("large", 16 * 1024 * 1024))), /larger than 16 MiB/);
  });

  it("refuses invalid names, URIs and descriptions", () => {
    for (const name of ["Upper", "a--b", "-a", "a_b", "a b", "../a", "", "a".repeat(65), 1]) {
      const frontmatter = { name, description: "x" };
      assert.throws(() => parseEntry({ ...entry("skill"), frontmatter }), /its name is invalid/, String(name));
    }
    const frontmatter = { name: "other", description: "x" };
    assert.throws(() => parseEntry({ ...entry("skill"), frontmatter }), /doesn't match its URI/);
    for (const uri of [
      "skill://skill",
      "skill/SKILL.md",
      "skill://a\nb/skill/SKILL.md",
      "skill://skill/skill.md",
      `skill://${"a".repeat(2048)}/skill/SKILL.md`,
      "skill://`x`/skill/SKILL.md",
    ]) {
      assert.throws(() => parseEntry({ ...entry("skill"), uri }), /its URI is invalid/, uri);
    }
    for (const description of [undefined, "", " \n", 1]) {
      assert.throws(
        () => parseEntry({ ...entry("skill"), frontmatter: { name: "skill", description } }),
        /no description/,
      );
    }
    const long = { name: "skill", description: "x", metadata: "x".repeat(64 * 1024) };
    assert.throws(() => parseEntry({ ...entry("skill"), frontmatter: long }), /frontmatter is too long/);
    for (const value of [null, "skill", [], {}]) assert.throws(() => parseEntry(value));
  });
});

describe("readInstructions", () => {
  const listed = parseEntry(entry("skill", { frontmatter: { metadata: { tags: ["a"], version: 1 } } }));
  const read = (text: string) => readInstructions(listed, Buffer.from(text));

  it("compares every field of the frontmatter", () => {
    const fields = 'name: skill\ndescription: "Does skill."\nmetadata:\n  version: 1\n  tags: [a]';
    assert.equal(read(`---\n${fields}\n---\n\nDo it.\n`), "Do it.");
    assert.throws(() => read(`---\n${fields}\nallowed-tools: Bash\n---\nDo it.`), /isn't the one the server listed/);
    assert.throws(() => read(`---\n${fields.replace("1", "2")}\n---\nDo it.`), /isn't the one the server listed/);
    assert.throws(() => read("Do it."), /isn't the one the server listed/);
  });

  it("refuses what isn't text or YAML", () => {
    assert.throws(() => read("---\n: [\n---\n"), /can't be read/);
    assert.throws(() => read("---\na: &a\n  self: *a\n---\n"), /can't be read/);
    assert.throws(() => readInstructions(listed, Buffer.from([0xff, 0xfe])), /can't be read/);
  });
});

describe("assignNames", () => {
  const names = (...skills: [server: string, uri: string][]) =>
    assignNames(
      skills.map(([server, uri]) => {
        const [, prefix, name] = /^(.*?)([^/]+)$/.exec(uri) as RegExpExecArray;
        return { server, entry: parseEntry(entry(name, { prefix })) };
      }),
    );

  it("puts the server first, in the form Pi expects", () => {
    assert.deepEqual(names(["linear", "triage"], ["My_Server", "triage"], ["__", "triage"]), [
      "linear-triage",
      "my-server-triage",
      "mcp-triage",
    ]);
  });

  it("tells skills of the same name apart by their paths", () => {
    assert.deepEqual(names(["acme", "billing/refunds"], ["acme", "support/refunds"], ["acme", "other"]), [
      "acme-billing-refunds",
      "acme-support-refunds",
      "acme-other",
    ]);
  });

  it("gives every skill a valid name of its own, in any order", () => {
    const skills: [string, string][] = [
      ["a-b", "c"],
      ["a", "b-c"],
      ["a", "x/b-c"],
      ["a_b", "c"],
      ["s", "a".repeat(64)],
      ["s".repeat(80), "b"],
      ["s".repeat(80), "c"],
    ];
    const assigned = names(...skills);

    assert.equal(new Set(assigned).size, skills.length);
    for (const name of assigned) assert.match(name, /^(?=.{1,64}$)[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.deepEqual(names(...skills.toReversed()), assigned.toReversed());
  });
});
