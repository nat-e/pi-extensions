import { join } from "node:path";
import { untilAborted } from "./abort.ts";
import { type CachedSkill, SkillCache } from "./cache.ts";
import { Connector, type PiEnvironment, type SkillConnection } from "./connection.ts";
import { describeEntry, parseEntry, SKILL_FILE, type SkillEntry } from "./entry.ts";
import { describeError, MismatchError, SkillError } from "./errors.ts";
import { assignNames, type ServedSkill } from "./names.ts";
import { pathKey } from "./paths.ts";
import type { Server } from "./servers.ts";

/** A skill that Pi lists. */
interface CatalogSkill extends CachedSkill {
  /** The skill as its server listed it last. */
  entry: SkillEntry;
  readonly source: Server;
  /** The loads that were asked for so far. Settles when they have ended. */
  queue: Promise<unknown>;
}

interface Listing {
  server: Server;
  entries: SkillEntry[];
  /** Notices for the user, each on one line. */
  problems: string[];
}

// Pi's terminal takes no input until the skills are listed.
const LIST_TIMEOUT_MS = 5_000;
const LOAD_TIMEOUT_MS = 120_000;
const MAX_SKILLS_PER_SERVER = 100;
const MAX_PROBLEMS_PER_SERVER = 5;
const MAX_SHOWN_PATHS = 50;
const NOT_AVAILABLE =
  "This skill of an MCP server isn't available in this session. The user can run /reload to list the skills again.";

/** The skills that the user's MCP servers had when a session started. Its subagents share it. */
export class SkillCatalog {
  /** Notices for the user about servers whose skills are missing. */
  readonly problems: string[] = [];
  /** The listing of the skills. Settles after little more than 5 seconds at most. Never rejects. */
  readonly ready: Promise<void>;
  private readonly cache: SkillCache;
  private readonly connector: Connector;
  private readonly skills = new Map<string, CatalogSkill>();
  /** The controller that `close` aborts. */
  private readonly closing = new AbortController();
  private pruning?: Promise<void>;

  /**
   * Starts to list the skills of all servers at once, without downloading them.
   *
   * @param folderId The ID that the name of the folder for the skills is made from.
   */
  constructor(pi: PiEnvironment, folderId: string, servers: readonly Server[]) {
    this.cache = new SkillCache(pi.agentDir, folderId);
    this.connector = new Connector(pi);
    this.ready = this.listAll(servers);
  }

  /** The SKILL.md files for Pi to list. */
  get skillFiles(): string[] {
    return [...this.skills.values()].map((skill) => this.path(skill, SKILL_FILE)).sort();
  }

  /** Returns the SKILL.md of the skill with this name in Pi, or undefined if there is none. */
  skillFile(name: string): string | undefined {
    const skill = this.skills.get(name);
    return skill && this.path(skill, SKILL_FILE);
  }

  /**
   * Loads the skill that a path belongs to.
   *
   * @param path An absolute path, also one of an earlier session, as in the history of a fork.
   * @returns The path of the checked file in this session, or undefined for a path that has nothing to do with skills.
   * @throws {SkillError} If that fails, or if the path isn't one of a file that the server listed, nor of a folder with
   *     such files where that is allowed.
   */
  async loadPath(
    path: string,
    { allowFolder, signal }: { allowFolder: boolean; signal?: AbortSignal },
  ): Promise<string | undefined> {
    const location = this.cache.locate(path);
    if (!location) return undefined;
    const { name, file } = location;
    if (name === undefined) {
      throw new SkillError(
        "This folder holds skills of MCP servers that may not be loaded. Use the folder of one skill instead.",
      );
    }
    const skill = this.skills.get(name);
    if (!skill) throw new SkillError(NOT_AVAILABLE);

    await this.load(name, signal);
    const paths = skill.entry.files.map((listed) => listed.path);
    const listedPath = findListedPath(paths, file, allowFolder);
    if (listedPath === undefined) {
      const shown = paths.slice(0, MAX_SHOWN_PATHS).join(", ");
      const others = paths.length > MAX_SHOWN_PATHS ? ` and ${paths.length - MAX_SHOWN_PATHS} more` : "";
      throw new SkillError(`The skill "${name}" has no such file. It has: ${shown}${others}.`);
    }
    return this.path(skill, listedPath);
  }

  /**
   * Loads the skills whose files a text may refer to, such as a command.
   *
   * @throws {SkillError} If that fails, or if the text refers to files of another session, which can't be checked here.
   */
  async loadMentioned(text: string, signal?: AbortSignal): Promise<void> {
    const { hasOwn, hasOther } = this.cache.findSessions(text);
    if (!hasOwn && !hasOther) return;
    const words = new Set(text.toLowerCase().match(/[a-z0-9-]+/g));
    const names = [...this.skills.keys()].filter((name) => words.has(name));
    if (hasOther) {
      const paths = names.map((name) => this.skillFile(name)).join(" or ");
      throw new SkillError(paths ? `This path is from another session. Read ${paths} instead.` : NOT_AVAILABLE);
    }
    for (const name of names) await this.load(name, signal);
  }

  /**
   * Makes sure that a skill and its supporting files are on disk, downloaded if needed and checked in any case.
   *
   * @throws {SkillError} If that fails, with a message for the user and the model.
   */
  async load(name: string, signal?: AbortSignal): Promise<void> {
    const skill = this.skills.get(name);
    if (!skill) throw new SkillError(NOT_AVAILABLE);
    const timeout = AbortSignal.timeout(LOAD_TIMEOUT_MS);
    const ended = AbortSignal.any([this.closing.signal, timeout, ...(signal ? [signal] : [])]);
    const previous = skill.queue;
    const loading = untilAborted(ended, previous).then(() => this.loadNow(skill, ended));
    skill.queue = Promise.allSettled([previous, loading]);
    try {
      await untilAborted(ended, loading);
    } catch (error) {
      let reason = describeError(error);
      if (timeout.aborted) reason = "the server took too long to answer";
      else if (ended.aborted) reason = "it was cancelled";
      throw new SkillError(`The skill "${name}" of the MCP server "${skill.server}" was not loaded: ${reason}.`);
    }
  }

  /** Ends all that runs, for good, and deletes the files. */
  async close(): Promise<void> {
    this.closing.abort();
    await this.ready;
    await Promise.all([...this.skills.values()].map(({ queue }) => queue));
    await Promise.all([this.connector.settle(), this.pruning, this.cache.clear()]);
  }

  private path(skill: CatalogSkill, file: string): string {
    return join(this.cache.folder(skill), file);
  }

  private async listAll(servers: readonly Server[]): Promise<void> {
    const listings = await Promise.all(servers.map((server) => this.list(server)));
    if (this.closing.signal.aborted) return;
    // A crash can leave skills that are no longer listed.
    await this.cache.clear();
    const served = listings.flatMap(({ server, entries }) => entries.map((entry) => ({ server, entry })));
    const names = assignNames(served.map(({ server, entry }): ServedSkill => ({ server: server.name, entry })));
    this.problems.push(...listings.flatMap(({ problems }) => problems));

    await Promise.all(
      served.map(async ({ server, entry }, index) => {
        const skill: CatalogSkill = {
          server: server.name,
          name: names[index],
          entry,
          source: server,
          queue: Promise.resolve(),
        };
        try {
          await this.cache.reset(skill);
          this.skills.set(skill.name, skill);
        } catch (error) {
          this.problems.push(`${server.name}: skipped "${entry.name}": ${describeError(error)}`);
        }
      }),
    );
    await this.cache.markUsed();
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
      const listing = await untilAborted(signal, this.connector.use(server, signal, listSkills));
      await this.cache.rememberServer(name, hasSkills);
      return { server, ...listing };
    } catch (error) {
      if (this.closing.signal.aborted) return { server, entries: [], problems: [] };
      // Pi reports servers that don't connect. This only adds what's missing because of it.
      const isExpected = hasSkills || this.cache.hadSkills(name);
      const reason = signal.aborted ? "it took too long to answer" : describeError(error);
      return { server, entries: [], problems: isExpected ? [`${name}: its skills are missing: ${reason}`] : [] };
    }
  }

  private async loadNow(skill: CatalogSkill, signal: AbortSignal): Promise<void> {
    await this.cache.markUsed();
    if (await this.cache.isLoaded(skill)) return;
    await this.connector.use(skill.source, signal, (connection) => this.download(skill, connection));
  }

  /** Downloads a skill. If a file isn't the one that was listed, asks once for the skill as it is now. */
  private async download(skill: CatalogSkill, connection: SkillConnection): Promise<void> {
    const load = () => this.cache.load(skill, (file) => connection.read(file.uri));
    try {
      await load();
    } catch (error) {
      if (!(error instanceof MismatchError)) throw error;
      const current = parseEntry(await connection.get(skill.entry.uri));
      if (current.uri !== skill.entry.uri) throw new SkillError("the server sent another skill instead");
      skill.entry = current;
      await this.cache.reset(skill);
      await load();
    }
  }
}

/** Checks the entries of a server page by page, up to the limit. Keeps nothing of the invalid ones but the reason. */
async function readList(
  server: string,
  pages: AsyncIterable<{ skills: unknown[]; hasMore: boolean }>,
): Promise<{ entries: SkillEntry[]; problems: string[] }> {
  const entries = new Map<string, SkillEntry>();
  const problems: string[] = [];
  let skippedCount = 0;
  let isComplete = true;
  for await (const { skills, hasMore } of pages) {
    isComplete = !hasMore;
    for (const value of skills) {
      if (entries.size === MAX_SKILLS_PER_SERVER) {
        isComplete = false;
        break;
      }
      try {
        const entry = parseEntry(value);
        if (entries.has(entry.uri)) throw new SkillError("the server listed it twice");
        entries.set(entry.uri, entry);
      } catch (error) {
        skippedCount++;
        if (problems.length < MAX_PROBLEMS_PER_SERVER) {
          problems.push(`${server}: skipped ${describeEntry(value)}: ${describeError(error)}`);
        }
      }
    }
    if (entries.size === MAX_SKILLS_PER_SERVER) break;
  }

  if (skippedCount > problems.length) {
    problems.push(`${server}: skipped ${skippedCount - problems.length} more skills`);
  }
  if (!isComplete) problems.push(`${server}: only its first ${entries.size} skills are available`);
  return { entries: [...entries.values()], problems };
}

/** Returns a path of a file, or of a folder with files, as the server writes it. */
function findListedPath(paths: string[], path: string, allowFolder: boolean): string | undefined {
  const wanted = pathKey(path);
  const file = paths.find((candidate) => pathKey(candidate) === wanted);
  if (file !== undefined || !allowFolder) return file;
  if (path === "") return "";
  const inside = paths.find((candidate) => pathKey(candidate).startsWith(`${wanted}/`));
  return inside?.split("/").slice(0, path.split("/").length).join("/");
}
