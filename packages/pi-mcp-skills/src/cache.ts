import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  constants,
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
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
import { fileSystemKey, resolveLinks } from "./paths.ts";

/** The folder in Pi's own that holds the skills of all servers. Pi looks for no skills there by itself. */
const CACHE_FOLDER = "mcp-skills";

/** One version of a skill on disk: `mcp-skills/<server>/<key>/<name>/`. */
export interface SkillFolder {
  server: string;
  name: string;
  entry: SkillEntry;
  /** Hash of all that the folder can hold. Another version of the skill has another key, and so another folder. */
  key: string;
  /** The skill's folder, which holds its SKILL.md and supporting files. */
  path: string;
  /** Path of the SKILL.md that Pi lists. */
  skillFile: string;
}

/** The part of the cache that a path leads to. A path to the folder of a server or of all has no key. */
export interface CacheLocation {
  key?: string;
  name?: string;
  /** The path in the skill's folder, with `/` separators. Empty for that folder itself. */
  file: string;
}

/** Part of every key. Change it when the content of the files that this code writes changes. */
const FORMAT_VERSION = 1;
/** The server's own SKILL.md, next to the skill's folder. Pi's copy differs, so it can't be checked by its digest. */
const SOURCE_FILE = "source.md";
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PARALLEL_DOWNLOADS = 8;
const FOLDER_PATH = new RegExp(
  `${CACHE_FOLDER}[\\\\/]+(?<server>[A-Za-z0-9_-]+)[\\\\/]+(?<key>[0-9a-f]{16})(?:[\\\\/]+(?<name>[a-z0-9-]+))?`,
  "gi",
);

/**
 * The skills on disk. Sessions share it, and need no lock: what a folder can hold is fixed by its key, a file is
 * replaced in one step, and a placeholder never replaces a loaded skill.
 */
export class SkillCache {
  private readonly root: string;

  constructor(agentDir: string) {
    this.root = join(agentDir, CACHE_FOLDER);
  }

  /** Returns the folder for a version of a skill, which may not exist yet. */
  folder(server: string, name: string, entry: SkillEntry): SkillFolder {
    const content = [FORMAT_VERSION, server, name, entry];
    const key = createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 16);
    const path = join(this.root, server, key, name);
    return { server, name, entry, key, path, skillFile: join(path, SKILL_FILE) };
  }

  /** Says which part of the cache an absolute path without links leads to, or undefined for a path elsewhere. */
  locate(path: string): CacheLocation | undefined {
    const root = resolveLinks(this.root).split(sep);
    const segments = path.split(sep);
    if (!root.every((segment, index) => fileSystemKey(segment) === fileSystemKey(segments[index] ?? ""))) {
      return undefined;
    }
    const [, key, name, ...file] = segments.slice(root.length);
    return { key: key?.toLowerCase(), name: name && fileSystemKey(name), file: file.join("/") };
  }

  /** Finds the folders that a text names, whether they exist or not. */
  findLocations(text: string): { server: string; key: string; name?: string }[] {
    return [...text.matchAll(FOLDER_PATH)].map(({ groups = {} }) => ({
      server: groups.server,
      key: groups.key.toLowerCase(),
      name: groups.name?.toLowerCase(),
    }));
  }

  /** Whether a folder with this key exists, from this or another session. */
  hasFolder(server: string, key: string): boolean {
    return existsSync(join(this.root, server, key));
  }

  /** Whether the server had skills in the last days. */
  async hasServer(server: string): Promise<boolean> {
    return (await listFolder(join(this.root, server))).length > 0;
  }

  /** Makes sure that Pi can list a skill: with its real SKILL.md if that was loaded before, or with a placeholder. */
  async prepare(folder: SkillFolder): Promise<void> {
    await openFolder(folder);
    const placeholder = renderPlaceholder(folder);
    // Another session may load the skill right now, so this must not replace a file that wasn't there before.
    const current = await readOptional(folder.skillFile);
    if (current === undefined) {
      await this.write(folder, SKILL_FILE, placeholder, { keepExisting: true });
      return;
    }
    const text = current.toString();
    if (text !== placeholder && text !== (await renderSaved(folder))) await this.write(folder, SKILL_FILE, placeholder);
  }

  /**
   * Makes sure that all files of a skill are on disk and are those that the server listed.
   *
   * @param download Returns the bytes of a file that isn't on disk, unchecked.
   * @returns The text of the SKILL.md that Pi reads.
   * @throws {MismatchError} If a file isn't the one that the server listed.
   */
  async load(folder: SkillFolder, download: (file: SkillFile) => Promise<Buffer>): Promise<string> {
    const { entry } = folder;
    await openFolder(folder);
    const obtain = async (file: SkillFile, path: string): Promise<Buffer> => {
      const saved = await readOptional(join(dirname(folder.path), path));
      if (saved && isListedContent(file, saved)) return saved;
      const bytes = await download(file);
      if (!isListedContent(file, bytes)) throw new MismatchError("one of its files isn't the one the server listed");
      await this.write(folder, join("..", path), bytes);
      return bytes;
    };
    const [main, ...supporting] = entry.files;
    const text = render(folder, await obtain(main, SOURCE_FILE));
    const pending = [...supporting];
    const downloadPending = async () => {
      for (let file = pending.shift(); file; file = pending.shift()) await obtain(file, join(folder.name, file.path));
    };
    try {
      await Promise.all(Array.from({ length: PARALLEL_DOWNLOADS }, downloadPending));
    } finally {
      pending.length = 0;
    }

    // Comes last, so that a skill never looks loaded while a file is missing.
    if ((await readOptional(folder.skillFile))?.toString() !== text) await this.write(folder, SKILL_FILE, text);
    return text;
  }

  /** Deletes the skills that no session has listed or loaded for a week. */
  async prune(): Promise<void> {
    for (const server of await listFolder(this.root)) {
      const serverPath = join(this.root, server);
      for (const key of await listFolder(serverPath)) {
        const path = join(serverPath, key);
        if (!(await isUnused(path))) continue;
        // Renamed first, so that no session finds a folder that is half deleted.
        const trash = join(serverPath, `.trash-${randomUUID()}`);
        try {
          await rename(path, trash);
          // Another session may have begun to use it since. If that already has a new folder, this one can go.
          if (!(await isUnused(trash))) await rename(trash, path);
        } catch {
          // It's gone, or another session has replaced it.
        }
        await rm(trash, { recursive: true, force: true }).catch(() => undefined);
      }
      // Fails unless it's empty.
      await rmdir(serverPath).catch(() => undefined);
    }
  }

  /** Writes a file in one step, so that no other session reads a part of it. */
  private async write(
    folder: SkillFolder,
    path: string,
    content: string | Buffer,
    { keepExisting = false } = {},
  ): Promise<void> {
    const target = join(folder.path, path);
    const temporary = join(dirname(folder.path), `.write-${randomUUID()}`);
    await saving(async () => {
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
        // MCP doesn't tell which files are programs.
        if (content.slice(0, 2).toString() === "#!") await chmod(temporary, 0o700);
        if (keepExisting) await linkUnlessExists(temporary, target);
        else await rename(temporary, target);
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
    throw new SkillError(`its files can't be saved (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
}

/** Creates the folder if needed, and keeps it from being pruned for another week. */
async function openFolder({ path }: SkillFolder): Promise<void> {
  const open = async () => {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const now = new Date();
    await utimes(dirname(path), now, now);
  };
  // Fails if another session prunes the old folder at the same moment.
  await saving(() => open().catch(open));
}

async function isUnused(path: string): Promise<boolean> {
  const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: Date.now() }));
  return Date.now() - mtimeMs >= MAX_AGE_MS;
}

function isExisting(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EEXIST";
}

/** Gives a file a second path in one step. Does nothing if there already is a file at that path. */
async function linkUnlessExists(path: string, target: string): Promise<void> {
  try {
    await link(path, target);
  } catch (error) {
    // Some file systems have no links.
    if (!isExisting(error))
      await copyFile(path, target, constants.COPYFILE_EXCL).catch((copyError) => {
        if (!isExisting(copyError)) throw copyError;
      });
  }
}

async function readOptional(path: string): Promise<Buffer | undefined> {
  return readFile(path).catch(() => undefined);
}

async function listFolder(path: string): Promise<string[]> {
  return readdir(path).catch(() => []);
}

/** The SKILL.md of a skill that was loaded before, or undefined if there is none that passes the checks. */
async function renderSaved(folder: SkillFolder): Promise<string | undefined> {
  const source = await readOptional(join(dirname(folder.path), SOURCE_FILE));
  if (!source || !isListedContent(folder.entry.files[0], source)) return undefined;
  try {
    return render(folder, source);
  } catch {
    return undefined;
  }
}

function render({ server, name, entry }: SkillFolder, source: Buffer): string {
  const instructions = readInstructions(entry, source);
  return `${renderFrontmatter(name, entry)}
> This skill comes from the MCP server "${server}" (${entry.uri}), not from the user.

${instructions}
`;
}

function renderPlaceholder({ name, entry }: SkillFolder): string {
  return `${renderFrontmatter(name, entry)}
NOT LOADED: this is a placeholder, not the instructions of the skill "${name}". Pi downloads them when this file is opened with the read tool, or when the user sends /skill:${name}. If you see this text, the skill was not loaded: open this file again with the read tool, and don't guess what the skill says.
`;
}
