import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import {
  isListedContent,
  readInstructions,
  renderFrontmatter,
  SKILL_FILE,
  type SkillEntry,
  type SkillFile,
} from "./entry.ts";
import { MismatchError, SkillError } from "./errors.ts";
import { pathKey, resolveLinks } from "./paths.ts";
import { errorCode } from "./values.ts";

/** A skill in the folder of a session: `mcp-skills/<session>/<server>/<name>/`. */
export interface CachedSkill {
  readonly server: string;
  readonly name: string;
  readonly entry: SkillEntry;
}

/** The part of the cache that a path leads to, in the folder of this or another session. */
export interface CacheLocation {
  /** The name of the skill, unless the path stops before it. */
  name?: string;
  /** The path in the skill's folder, with `/` separators. Empty for that folder itself. */
  file: string;
}

/** The folder in Pi's own that holds the skills of all sessions. Pi looks for no skills there by itself. */
const CACHE_FOLDER = "mcp-skills";
/** The folder with an empty file for each server that had skills when it was last asked. */
const SERVERS_FOLDER = "servers";
const SESSION_PATH = new RegExp(`${CACHE_FOLDER}[\\\\/]+(?:\\.[\\\\/]+)*([0-9a-f]{16})(?![0-9a-f])`, "gi");
// A session deletes its folder when it ends, so only those of sessions that crashed get this old.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PARALLEL_DOWNLOADS = 8;

/** The skills of one session on disk. Each session has its own folder, so it can't change those of another. */
export class SkillCache {
  private readonly root: string;
  /** The name of the session's folder, which stays the same when the session is resumed. */
  private readonly sessionKey: string;
  /** The text of the SKILL.md of each loaded skill, by name. */
  private readonly loadedTexts = new Map<string, string>();

  /** @param folderId The ID that the name of the session's folder is made from. */
  constructor(agentDir: string, folderId: string) {
    this.root = join(agentDir, CACHE_FOLDER);
    this.sessionKey = createHash("sha256").update(folderId).digest("hex").slice(0, 16);
  }

  /** Returns the path of a skill's folder. */
  folder({ server, name }: CachedSkill): string {
    return join(this.root, this.sessionKey, server, name);
  }

  /** Replaces all that is in a skill's folder with a placeholder that Pi can list. */
  async reset(skill: CachedSkill): Promise<void> {
    this.loadedTexts.delete(skill.name);
    await saving(() => rm(this.folder(skill), { recursive: true, force: true }));
    await this.write(join(this.folder(skill), SKILL_FILE), renderPlaceholder(skill));
  }

  /** Whether the skill was loaded and its files are still those that the server listed. */
  async isLoaded(skill: CachedSkill): Promise<boolean> {
    const text = this.loadedTexts.get(skill.name);
    if (text === undefined) return false;
    const [, ...supporting] = skill.entry.files;
    const saved = await readOptional(join(this.folder(skill), SKILL_FILE));
    if (saved?.toString() !== text) return false;
    const checks = await Promise.all(supporting.map((file) => this.hasFile(skill, file)));
    return checks.every((isSaved) => isSaved);
  }

  /**
   * Puts all files of a skill on disk that aren't there yet.
   *
   * @param download Returns the bytes of a file, unchecked.
   * @throws {MismatchError} If a file isn't the one that the server listed.
   */
  async load(skill: CachedSkill, download: (file: SkillFile) => Promise<Buffer>): Promise<void> {
    const downloadChecked = async (file: SkillFile) => {
      const bytes = await download(file);
      if (!isListedContent(file, bytes)) throw new MismatchError("one of its files isn't the one the server listed");
      return bytes;
    };
    const [main, ...supporting] = skill.entry.files;
    const text = render(skill, await downloadChecked(main));

    const pending = [...supporting];
    const downloadPending = async () => {
      for (let file = pending.shift(); file; file = pending.shift()) {
        if (await this.hasFile(skill, file)) continue;
        try {
          await this.write(join(this.folder(skill), file.path), await downloadChecked(file));
        } catch (error) {
          pending.length = 0;
          throw error;
        }
      }
    };
    // Waits for all, so that none writes to the folder after this has failed.
    const results = await Promise.allSettled(Array.from({ length: PARALLEL_DOWNLOADS }, downloadPending));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;

    // Comes last, so that a skill never looks loaded while a file is missing.
    await this.write(join(this.folder(skill), SKILL_FILE), text);
    this.loadedTexts.set(skill.name, text);
  }

  /** Returns the part of the cache that an absolute path leads to, or undefined for a path elsewhere. */
  locate(path: string): CacheLocation | undefined {
    const root = resolveLinks(this.root).split(sep);
    const segments = resolveLinks(path).split(sep);
    if (!root.every((segment, index) => pathKey(segment) === pathKey(segments[index] ?? ""))) {
      return undefined;
    }
    const [_session, _server, name, ...file] = segments.slice(root.length);
    return { name: name && pathKey(name), file: file.join("/") };
  }

  /** Finds out whether a text names the folder of this session, or that of another session that exists. */
  findSessions(text: string): { hasOwn: boolean; hasOther: boolean } {
    const keys = [...text.matchAll(SESSION_PATH)].map(([, key]) => key.toLowerCase());
    return {
      // Also without the folder above it, as in a relative path.
      hasOwn: text.toLowerCase().includes(this.sessionKey),
      hasOther: keys.some((key) => key !== this.sessionKey && existsSync(join(this.root, key))),
    };
  }

  /** Whether a server had skills when it was last asked. */
  hadSkills(server: string): boolean {
    return existsSync(join(this.root, SERVERS_FOLDER, server));
  }

  /** Remembers whether a server has skills, for {@link hadSkills}. */
  async rememberServer(server: string, hasSkills: boolean): Promise<void> {
    const path = join(this.root, SERVERS_FOLDER, server);
    // Only matters for a notice, so it may fail.
    await (hasSkills ? this.write(path, "") : rm(path, { force: true })).catch(() => undefined);
  }

  /** Keeps the session's folder from being pruned, if there is one. */
  async markUsed(): Promise<void> {
    const now = new Date();
    await utimes(join(this.root, this.sessionKey), now, now).catch(() => undefined);
  }

  /** Deletes the session's folder, which can also be left from before a crash. */
  async clear(): Promise<void> {
    await rm(join(this.root, this.sessionKey), { recursive: true, force: true }).catch(() => undefined);
  }

  /** Deletes the folders of sessions that ended without doing so. */
  async prune(): Promise<void> {
    for (const name of await readdir(this.root).catch(() => [])) {
      const path = join(this.root, name);
      const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: Date.now() }));
      const isOld = Date.now() - mtimeMs > MAX_AGE_MS;
      if (isOld && name !== SERVERS_FOLDER) await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async hasFile(skill: CachedSkill, file: SkillFile): Promise<boolean> {
    const bytes = await readOptional(join(this.folder(skill), file.path));
    return bytes !== undefined && isListedContent(file, bytes);
  }

  /** Writes a file in one step, so that nobody reads a part of it. */
  private async write(path: string, content: string | Buffer): Promise<void> {
    const temporary = join(dirname(path), `.write-${randomUUID()}`);
    await saving(async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
        // MCP doesn't tell which files are programs.
        if (content.slice(0, 2).toString() === "#!") await chmod(temporary, 0o700);
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    });
  }
}

async function saving(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    throw new SkillError(`its files can't be saved (${errorCode(error) ?? "unknown error"})`);
  }
}

async function readOptional(path: string): Promise<Buffer | undefined> {
  return readFile(path).catch(() => undefined);
}

function render({ server, name, entry }: CachedSkill, source: Buffer): string {
  const instructions = readInstructions(entry, source);
  return `${renderFrontmatter(name, entry)}
> This skill comes from the MCP server "${server}" (${entry.uri}), not from the user.

${instructions}
`;
}

function renderPlaceholder({ name, entry }: CachedSkill): string {
  return `${renderFrontmatter(name, entry)}
NOT LOADED: this is a placeholder, not the instructions of the skill "${name}". Pi downloads them when this file is opened with the read tool, or when the user sends /skill:${name}. If you see this text, the skill was not loaded: open this file once more with the read tool. If that shows the same, this agent runs without @nat-e/pi-mcp-skills and can't load the skill: say so, and don't guess what the skill says.
`;
}
