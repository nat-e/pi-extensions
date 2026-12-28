import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { MismatchError, SkillError } from "./errors.ts";
import { pathKey } from "./paths.ts";
import { isRecord } from "./values.ts";

/** A file of a skill, as its server lists it. */
export interface SkillFile {
  uri: string;
  /** Path in the skill's folder, with `/` separators. Safe to join to that folder on any system. */
  path: string;
  /** `sha256:<hex>` of the file's bytes. */
  digest: string;
  size: number;
}

/** A skill as its server lists it, checked. */
export interface SkillEntry {
  /** URI of its SKILL.md, which identifies it on its server. */
  uri: string;
  /** The URI's path without `/SKILL.md`, such as `acme/billing/refunds`. */
  skillPath: string;
  name: string;
  frontmatter: Record<string, unknown>;
  /** Every file of the skill, SKILL.md first. */
  files: SkillFile[];
}

/** The name of the file with a skill's instructions. */
export const SKILL_FILE = "SKILL.md";
// The two limits that every host must support: https://github.com/modelcontextprotocol/ext-skills
const MAX_FILES = 512;
/** The largest size of all files of a skill together. */
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_PATH_LENGTH = 512;
const MAX_URI_LENGTH = 2048;
const MAX_FRONTMATTER_LENGTH = 64 * 1024;
const MAX_SEGMENT_BYTES = 255;

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SKILL_URI = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^\s\p{Cc}\p{Bidi_Control}"'`<>\\?#]+)\/SKILL\.md$/u;
// Characters that Windows doesn't allow or reads as something else, and those that hide or reorder text.
const UNSAFE_CHARACTERS = /[\\:*?"<>|\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/**
 * Checks an entry of `skills/list` or `skills/get`.
 *
 * @throws {SkillError} If the skill can't be used, with the reason.
 */
export function parseEntry(raw: unknown): SkillEntry {
  if (!isRecord(raw) || typeof raw.uri !== "string") throw new SkillError("it has no URI");
  const { uri, frontmatter, resources } = raw;
  const skillPath = uri.length <= MAX_URI_LENGTH ? SKILL_URI.exec(uri)?.[1] : undefined;
  if (!skillPath) throw new SkillError("its URI is invalid");
  if (!isRecord(frontmatter)) throw new SkillError("it has no frontmatter");
  if (JSON.stringify(frontmatter).length > MAX_FRONTMATTER_LENGTH) throw new SkillError("its frontmatter is too long");
  const { name, description } = frontmatter;
  if (typeof name !== "string" || name.length > MAX_NAME_LENGTH || !NAME.test(name)) {
    throw new SkillError("its name is invalid");
  }
  if (skillPath.split("/").at(-1) !== name) throw new SkillError("its name doesn't match its URI");
  if (typeof description !== "string" || cleanLine(description) === "") {
    throw new SkillError("it has no description");
  }
  if (resources === "dynamic") throw new SkillError("its content is generated, so it can't be checked");
  return { uri, skillPath, name, frontmatter, files: parseFiles(uri, resources) };
}

/** Names a skill whose entry is invalid. An invalid name isn't shown, as it can hold anything. */
export function describeEntry(raw: unknown): string {
  const name = isRecord(raw) && isRecord(raw.frontmatter) ? raw.frontmatter.name : undefined;
  return typeof name === "string" && name.length <= MAX_NAME_LENGTH && NAME.test(name) ? `"${name}"` : "a skill";
}

function parseFiles(skillUri: string, resources: unknown): SkillFile[] {
  if (!Array.isArray(resources)) throw new SkillError("it has no list of files");
  if (resources.length > MAX_FILES) throw new SkillError(`it has more than ${MAX_FILES} files`);
  const rootUri = skillUri.slice(0, -SKILL_FILE.length);
  const files = resources.map((resource) => parseFile(rootUri, resource));

  // Names that differ only in case, for example, would share a file on some systems.
  const keys = new Set(files.map(({ path }) => pathKey(path)));
  if (keys.size < files.length) throw new SkillError("two of its files have the same path");
  for (const { path } of files) {
    const segments = pathKey(path).split("/");
    for (let count = 1; count < segments.length; count++) {
      if (keys.has(segments.slice(0, count).join("/"))) throw new SkillError("one of its files is also a folder");
    }
  }

  const totalBytes = files.reduce((sum, { size }) => sum + size, 0);
  if (totalBytes > MAX_SKILL_BYTES) throw new SkillError("its files are larger than 16 MiB");
  const main = files.find(({ uri }) => uri === skillUri);
  if (!main) throw new SkillError(`its list of files has no ${SKILL_FILE}`);
  return [main, ...files.filter((file) => file !== main)];
}

function parseFile(rootUri: string, resource: unknown): SkillFile {
  if (!isRecord(resource)) throw new SkillError("its list of files is invalid");
  const { uri, digest, size } = resource;
  const path = typeof uri === "string" && uri.startsWith(rootUri) ? decodePath(uri.slice(rootUri.length)) : undefined;
  if (typeof uri !== "string" || path === undefined) throw new SkillError("one of its files has an unsafe path");
  if (typeof digest !== "string" || !DIGEST.test(digest)) throw new SkillError("one of its files has no valid digest");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    throw new SkillError("one of its files has no valid size");
  }
  return { uri, path, digest, size };
}

/** Returns the path a URI's end stands for, or undefined if it could lead out of its folder on some system. */
function decodePath(encoded: string): string | undefined {
  let path: string;
  try {
    path = decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
  const isSafe =
    path.length <= MAX_PATH_LENGTH &&
    path.isWellFormed() &&
    !UNSAFE_CHARACTERS.test(path) &&
    path
      .split("/")
      .every(
        (segment) =>
          segment !== "" &&
          !/[. ]$/.test(segment) &&
          !WINDOWS_DEVICE.test(segment) &&
          Buffer.byteLength(segment) <= MAX_SEGMENT_BYTES,
      );
  return isSafe ? path : undefined;
}

/** Whether these are the bytes that the server listed for the file. */
export function isListedContent(file: SkillFile, bytes: Uint8Array): boolean {
  return bytes.byteLength === file.size && `sha256:${createHash("sha256").update(bytes).digest("hex")}` === file.digest;
}

/**
 * Returns the instructions in a SKILL.md whose bytes were checked, without its frontmatter.
 *
 * @throws {MismatchError} If its frontmatter isn't the one that the server listed.
 */
export function readInstructions(entry: SkillEntry, source: Uint8Array): string {
  let frontmatter: unknown;
  let body: string;
  try {
    const parsed = parseFrontmatter(new TextDecoder("utf-8", { fatal: true }).decode(source));
    // Fails if YAML aliases make it circular.
    frontmatter = asJson(parsed.frontmatter);
    body = parsed.body;
  } catch {
    throw new MismatchError(`its ${SKILL_FILE} can't be read`);
  }
  if (!isDeepStrictEqual(frontmatter, asJson(entry.frontmatter))) {
    throw new MismatchError(`the frontmatter of its ${SKILL_FILE} isn't the one the server listed`);
  }
  return body;
}

function asJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

/** Returns the frontmatter for Pi's copy of a skill. Fields that could grant permissions are left out. */
export function renderFrontmatter(name: string, { frontmatter }: SkillEntry): string {
  const lines = [`name: ${name}`, `description: ${quote(frontmatter.description)}`];
  for (const field of ["license", "compatibility"]) {
    if (typeof frontmatter[field] === "string") lines.push(`${field}: ${quote(frontmatter[field])}`);
  }
  if (frontmatter["disable-model-invocation"] === true) lines.push("disable-model-invocation: true");
  return `---\n${lines.join("\n")}\n---\n`;
}

/** Returns a text as a YAML string on one line. JSON strings are YAML too. */
function quote(value: unknown): string {
  return JSON.stringify(cleanLine(String(value)));
}

/** Returns a text on one line of limited length, without characters that hide or reorder parts of it. */
function cleanLine(text: string): string {
  return (
    text
      .toWellFormed()
      .replace(/\p{Bidi_Control}/gu, "")
      .replace(/[\p{Cc}\s]+/gu, " ")
      .trim()
      .slice(0, MAX_DESCRIPTION_LENGTH)
      // The first half of a character that was cut in two
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd()
  );
}
