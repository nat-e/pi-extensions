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
const KEY_IN_PATH = new RegExp(`${CACHE_FOLDER}[\\\\/]+[A-Za-z0-9_-]+[\\\\/]+([0-9a-f]{16})(?![0-9a-f])`, "g");

/** The skills that the user's MCP servers had when a session started. Its subagents share it. */
export class SkillCatalog {
  /** What the user should know about servers whose skills are missing. */
  readonly problems: string[] = [];
  private readonly cache: SkillCache;
  private readonly connector: Connector;
  private readonly skills = new Map<string, CatalogSkill>();
  /** Aborted by `close`. */
  private closing = new AbortController();
  private pruning: Promise<void> = Promise.resolve();

  constructor(pi: PiEnvironment) {
    this.cache = new SkillCache(pi.agentDir);
    this.connector = new Connector(pi);
  }

  /**
   * Lists the skills of all servers at once, without downloading them. Takes little more than 5 seconds at most, and
   * never rejects.
   */
  async discover(servers: readonly Server[]): Promise<void> {
    const listings = await Promise.all(servers.map((server) => this.list(server)));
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

  /** The SKILL.md files for Pi to list, by name. */
  get skillFiles(): string[] {
    return [...this.skills.values()].map(({ listed }) => listed.skillFile).sort();
  }

  /** Returns the listed version of the skill with this name in Pi. */
  find(name: string): SkillFolder | undefined {
    return this.skills.get(name)?.listed;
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
    const loading = skill.queue.then(() => this.loadNow(skill, signal));
    skill.queue = loading.catch(() => undefined);
    return loading;
  }

  /** Ends all that runs. A subagent that outlives the session can still load skills. */
  async close(): Promise<void> {
    this.closing.abort();
    this.closing = new AbortController();
    await Promise.all([this.connector.settle(), this.pruning]);
  }

  private async list(server: Server): Promise<Listing> {
    const signal = AbortSignal.any([this.closing.signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]);
    const { name } = server;
    let hasSkills = false;
    try {
      const listed = await untilAborted(
        signal,
        this.connector.use(server, signal, async (connection) => {
          hasSkills = connection.hasSkills;
          return hasSkills ? connection.list(MAX_SKILLS_PER_SERVER) : { entries: [], isComplete: true };
        }),
      );
      const { entries, problems } = parseEntries(name, listed.entries);
      if (!listed.isComplete) problems.push(`${name}: only its first ${MAX_SKILLS_PER_SERVER} skills are available`);
      return { server, entries, problems };
    } catch (error) {
      // Pi reports servers that don't connect. This only adds what's missing because of it.
      const isExpected = hasSkills || (await this.cache.hasServer(name));
      const reason = signal.aborted ? "it took too long to answer" : describeError(error);
      return { server, entries: [], problems: isExpected ? [`${name}: its skills are missing: ${reason}`] : [] };
    }
  }

  private async loadNow(skill: CatalogSkill, callerSignal: AbortSignal | undefined): Promise<LoadedSkill> {
    const timeout = AbortSignal.timeout(LOAD_TIMEOUT_MS);
    const signal = AbortSignal.any([this.closing.signal, timeout, ...(callerSignal ? [callerSignal] : [])]);
    try {
      const text =
        (await this.loadSaved(skill.current)) ??
        (await untilAborted(
          signal,
          this.connector.use(skill.server, signal, (connection) => this.download(skill, connection)),
        ));
      return { folder: skill.current, text, isNewer: skill.current.key !== skill.listed.key };
    } catch (error) {
      let reason = describeError(error);
      if (timeout.aborted) reason = "the server took too long to answer";
      else if (signal.aborted) reason = "it was cancelled";
      const { name, server } = skill.listed;
      throw new SkillError(`The skill "${name}" of the MCP server "${server}" was not loaded: ${reason}.`);
    }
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

function parseEntries(server: string, raw: readonly unknown[]): { entries: SkillEntry[]; problems: string[] } {
  const entries = new Map<string, SkillEntry>();
  const problems: string[] = [];
  for (const value of raw) {
    try {
      const entry = parseEntry(value);
      if (entries.has(entry.uri)) throw new SkillError("the server listed it twice");
      entries.set(entry.uri, entry);
    } catch (error) {
      const name = isRecord(value) && isRecord(value.frontmatter) ? value.frontmatter.name : undefined;
      // An invalid name isn't shown, as it can hold anything.
      const label = typeof name === "string" && /^[a-z0-9-]{1,64}$/.test(name) ? `"${name}"` : "a skill";
      problems.push(`${server}: skipped ${label}: ${describeError(error)}`);
    }
  }
  if (problems.length > MAX_PROBLEMS_PER_SERVER) {
    const count = problems.length - MAX_PROBLEMS_PER_SERVER + 1;
    problems.splice(MAX_PROBLEMS_PER_SERVER - 1, count, `${server}: skipped ${count} more skills`);
  }
  return { entries: [...entries.values()], problems };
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

/** Returns the keys of all skill folders whose paths are in a text. */
export function findKeys(text: string): string[] {
  return [...new Set([...text.matchAll(KEY_IN_PATH)].map(([, key]) => key))];
}
