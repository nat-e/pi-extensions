import { createHash } from "node:crypto";
import type { SkillEntry } from "./entry.ts";

/** A skill and the name its server has in the user's configuration. */
export interface ServedSkill {
  server: string;
  entry: SkillEntry;
}

/** The longest name of a skill. */
const MAX_LENGTH = 64;

/**
 * Returns the name of each skill in Pi: `<server>-<skill>`. Skills that would share one all get a longer name, with
 * their whole path and then a hash, so that no name depends on the order of the servers or their skills.
 */
export function assignNames(skills: readonly ServedSkill[]): string[] {
  const attempts = skills.map((skill) => {
    const names = [
      `${slug(skill.server) || "mcp"}-${skill.entry.name}`,
      `${slug(skill.server) || "mcp"}-${slug(skill.entry.skillPath)}`,
    ];
    return [...names.filter((name) => name.length <= MAX_LENGTH), withHash(names[0], skill)];
  });
  while (true) {
    const names = attempts.map(([name]) => name);
    const clashing = attempts.filter(
      ([name], index) => names.indexOf(name) !== index || names.lastIndexOf(name) !== index,
    );
    const improvable = clashing.filter((attempt) => attempt.length > 1);
    if (improvable.length === 0) return names;
    for (const attempt of improvable) attempt.shift();
  }
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function withHash(name: string, { server, entry }: ServedSkill): string {
  const hash = createHash("sha256").update(`${server}\0${entry.uri}`).digest("hex").slice(0, 8);
  return `${name.slice(0, MAX_LENGTH - hash.length - 1).replace(/-+$/, "")}-${hash}`;
}
