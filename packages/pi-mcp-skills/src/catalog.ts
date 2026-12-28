import { CACHE_FOLDER, SkillCache, type SkillFolder } from "./cache.ts";
import { Connector, type PiEnvironment, type SkillConnection } from "./connection.ts";
import { isRecord, parseEntry, type SkillEntry } from "./entry.ts";
import { describeError, MismatchError, SkillError } from "./errors.ts";
import { assignNames, type ServedSkill } from "./names.ts";
import type { Server } from "./servers.ts";

/** A skill that Pi lists. */
interface CatalogSkill {
  server: Server;
  /** The version that Pi lists. Its path is in the prompt, so it stays the same. */
  listed: SkillFolder;
  /** The version to use, which is newer once the skill has changed on its server. */
  current: SkillFolder;
  /** Settles when the last load that was asked for has ended. */
  queue: Promise<unknown>;
}

/** A loaded skill. */
export interface LoadedSkill {
  folder: SkillFolder;
  /** The text of its SKILL.md. */
  text: string;
  /** Whether it's another version than the one that Pi lists, in another folder. */
  isNewer: boolean;
}

interface Listing {
  server: Server;
  entries: SkillEntry[];
  /** What the user should know, each on one line. */
  problems: string[];
}

/** Pi's terminal takes no input until the skills are listed. */
const LIST_TIMEOUT_MS = 5_000;
const LOAD_TIMEOUT_MS = 120_000;
const MAX_SKILLS_PER_SERVER = 100;
const MAX_PROBLEMS_PER_SERVER = 5;
const KEY = /(?<![0-9a-f])[0-9a-f]{16}(?![0-9a-f])/g;
const FOLDER_PATH = new RegExp(
  `${CACHE_FOLDER}[\\\\/]+(?<server>[A-Za-z0-9_-]+)[\\\\/]+(?<key>[0-9a-f]{16})(?:[\\\\/]+(?<name>[a-z0-9-]+))?`,
  "g",
);

/** The skills that the user's MCP servers had when a session started. Its subagents share it. */
export class SkillCatalog {
  /** What the user should know about servers whose skills are missing. */
  readonly problems: string[] = [];
  private readonly cache: SkillCache;
  private readonly connector: Connector;
  private readonly skills = new Map<string, CatalogSkill>();
  /** Aborted by `close`. */
  private readonly closing = new AbortController();
  private discovery: Promise<void> | undefined;
  private pruning: Promise<void> | undefined;

  constructor(pi: PiEnvironment) {
    this.cache = new SkillCache(pi.agentDir);
    this.connector = new Connector(pi);
  }

  /**
   * Lists the skills of all servers at once, without downloading them. Takes little more than 5 seconds at most, and
   * never rejects.
   */
  discover(servers: readonly Server[]): Promise<void> {
    this.discovery ??= this.listAll(servers);
    return this.discovery;
  }

  /** The SKILL.md files for Pi to list, by name. */
  get skillFiles(): string[] {
    return [...this.skills.values()].map(({ listed }) => listed.skillFile).sort();
  }

  /** Returns the listed version of the skill with this name in Pi. */
  find(name: string): SkillFolder | undefined {
    return this.skills.get(name)?.listed;
  }

  /**
   * Returns the folder and file names that lead from the folder of all skills to an absolute path:
   * `[server, key, name, ...]`. For a path elsewhere, returns undefined.
   */
  locate(path: string): string[] | undefined {
    const names = this.cache.locate(path);
    if (names) return names;
    // The same folder can have another path through a link.
    const segments = path.split(/[\\/]/);
    const keyIndex = segments.findIndex((segment) => this.findByKey(segment));
    return keyIndex > 0 ? segments.slice(keyIndex - 1) : undefined;
  }

  /**
   * Returns the skill folders that a text names.
   *
   * @returns The listed or newer versions of skills, and the first folder that is none of those but exists.
   */
  findKeys(text: string): { known: SkillFolder[]; unknown?: { name?: string } } {
    const keys = new Set([...text.matchAll(KEY)].map(([key]) => key));
    const known = [...keys].map((key) => this.findByKey(key)).filter((folder) => folder !== undefined);
    const unknown = [...text.matchAll(FOLDER_PATH)]
      .map(({ groups = {} }) => groups)
      .find(({ server, key }) => !this.findByKey(key) && this.cache.hasFolder(server, key));
    return { known, ...(unknown ? { unknown: { name: unknown.name } } : {}) };
  }

  /** Returns the listed or newer version of a skill with this key. */
  findByKey(key: string): SkillFolder | undefined {
    for (const { listed, current } of this.skills.values()) {
      if (listed.key === key) return listed;
      if (current.key === key) return current;
    }
    return undefined;
  }

  /**
   * Makes sure that a skill and its supporting files are on disk, downloaded if needed and checked in any case.
   *
   * @throws {SkillError} If that fails, with a message for the user and the model.
   */
  async load(name: string, signal?: AbortSignal): Promise<LoadedSkill> {
    const skill = this.skills.get(name);
    if (!skill) throw new SkillError(`There is no skill "${name}".`);
    const timeout = AbortSignal.timeout(LOAD_TIMEOUT_MS);
    const ended = AbortSignal.any([this.closing.signal, timeout, ...(signal ? [signal] : [])]);
    const previous = skill.queue;
    const loading = untilAborted(ended, previous).then(() => this.loadNow(skill, ended));
    skill.queue = Promise.allSettled([previous, loading]);
    try {
      return await loading;
    } catch (error) {
      let reason = describeError(error);
      if (timeout.aborted) reason = "the server took too long to answer";
      else if (ended.aborted) reason = "it was cancelled";
      const { server } = skill.listed;
      throw new SkillError(`The skill "${name}" of the MCP server "${server}" was not loaded: ${reason}.`);
    }
  }

  /** Ends all that runs, for good. */
  async close(): Promise<void> {
    this.closing.abort();
    await this.discovery;
    await Promise.all([this.connector.settle(), this.pruning]);
  }

  private async listAll(servers: readonly Server[]): Promise<void> {
    const listings = await Promise.all(servers.map((server) => this.list(server)));
    if (this.closing.signal.aborted) return;
    const served = listings.flatMap(({ server, entries }) => entries.map((entry) => ({ server, entry })));
    const names = assignNames(served.map(({ server, entry }): ServedSkill => ({ server: server.name, entry })));
    this.problems.push(...listings.flatMap(({ problems }) => problems));

    await Promise.all(
      served.map(async ({ server, entry }, index) => {
        const folder = this.cache.folder(server.name, names[index], entry);
        try {
          await this.cache.prepare(folder);
        } catch (error) {
          this.problems.push(`${server.name}: skipped "${entry.name}": ${describeError(error)}`);
          return;
        }
        this.skills.set(folder.name, { server, listed: folder, current: folder, queue: Promise.resolve() });
      }),
    );
    this.pruning = this.cache.prune();
  }

  private async list(server: Server): Promise<Listing> {
    const signal = AbortSignal.any([this.closing.signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]);
    const { name } = server;
    let hasSkills = false;
    const listSkills = async (connection: SkillConnection) => {
      hasSkills = connection.hasSkills;
      return hasSkills ? readList(name, connection.list()) : { entries: [], problems: [] };
    };
    try {
      return { server, ...(await untilAborted(signal, this.connector.use(server, signal, listSkills))) };
    } catch (error) {
      if (this.closing.signal.aborted) return { server, entries: [], problems: [] };
      // Pi reports servers that don't connect. This only adds what's missing because of it.
      const isExpected = hasSkills || (await this.cache.hasServer(name));
      const reason = signal.aborted ? "it took too long to answer" : describeError(error);
      return { server, entries: [], problems: isExpected ? [`${name}: its skills are missing: ${reason}`] : [] };
    }
  }

  private async loadNow(skill: CatalogSkill, signal: AbortSignal): Promise<LoadedSkill> {
    const download = () => this.connector.use(skill.server, signal, (connection) => this.download(skill, connection));
    const text = (await this.loadSaved(skill.current)) ?? (await untilAborted(signal, download()));
    return { folder: skill.current, text, isNewer: skill.current.key !== skill.listed.key };
  }

  /** Returns the text of a skill whose files are all on disk, or undefined if it has to be downloaded. */
  private async loadSaved(folder: SkillFolder): Promise<string | undefined> {
    let isMissing = false;
    try {
      return await this.cache.load(folder, async () => {
        isMissing = true;
        throw new SkillError("it isn't on disk");
      });
    } catch (error) {
      if (isMissing || error instanceof MismatchError) return undefined;
      throw error;
    }
  }

  /** Downloads a skill. If a file isn't the one that was listed, asks once for the skill as it is now. */
  private async download(skill: CatalogSkill, connection: SkillConnection): Promise<string> {
    const { server, name, entry, key } = skill.current;
    const load = (folder: SkillFolder) => this.cache.load(folder, (file) => connection.read(file.uri));
    try {
      return await load(skill.current);
    } catch (error) {
      if (!(error instanceof MismatchError)) throw error;
      const refreshed = parseEntry(await connection.get(entry.uri));
      if (refreshed.uri !== entry.uri) throw new SkillError("the server sent another skill instead");
      const folder = this.cache.folder(server, name, refreshed);
      if (folder.key === key) throw error;
      const text = await load(folder);
      skill.current = folder;
      return text;
    }
  }
}

/** Checks the entries of a server page by page, up to the limit. Keeps nothing of the invalid ones but the reason. */
async function readList(
  server: string,
  pages: AsyncIterable<unknown[]>,
): Promise<{ entries: SkillEntry[]; problems: string[] }> {
  const entries = new Map<string, SkillEntry>();
  const problems: string[] = [];
  let skippedCount = 0;
  const result = () => {
    const hiddenCount = skippedCount - problems.length;
    const more = hiddenCount > 0 ? [`${server}: skipped ${hiddenCount} more skills`] : [];
    return { entries: [...entries.values()], problems: [...problems, ...more] };
  };

  for await (const page of pages) {
    for (const value of page) {
      if (entries.size === MAX_SKILLS_PER_SERVER) {
        const { problems: skipped } = result();
        const limit = `${server}: only its first ${MAX_SKILLS_PER_SERVER} skills are available`;
        return { entries: [...entries.values()], problems: [...skipped, limit] };
      }
      try {
        const entry = parseEntry(value);
        if (entries.has(entry.uri)) throw new SkillError("the server listed it twice");
        entries.set(entry.uri, entry);
      } catch (error) {
        skippedCount++;
        if (problems.length < MAX_PROBLEMS_PER_SERVER) {
          problems.push(`${server}: skipped ${describeSkill(value)}: ${describeError(error)}`);
        }
      }
    }
  }
  return result();
}

/** Names a skill that may be invalid. An invalid name isn't shown, as it can hold anything. */
function describeSkill(value: unknown): string {
  const name = isRecord(value) && isRecord(value.frontmatter) ? value.frontmatter.name : undefined;
  return typeof name === "string" && /^[a-z0-9-]{1,64}$/.test(name) ? `"${name}"` : "a skill";
}

/** Settles like the promise, or rejects when the signal is aborted. For work that may not stop by itself. */
async function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  if (signal.aborted) onAbort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
