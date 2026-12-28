import { join } from "node:path";
import { untilAborted } from "./abort.ts";
import { type CachedSkill, type CacheLocation, SkillCache } from "./cache.ts";
import { Connector, type PiEnvironment, type SkillConnection } from "./connection.ts";
import { parseEntry, SKILL_FILE, type SkillEntry } from "./entry.ts";
import { describeError, MismatchError, SkillError } from "./errors.ts";
import { assignNames, type ServedSkill } from "./names.ts";
import type { Server } from "./servers.ts";
import { isRecord } from "./values.ts";

/** A skill that Pi lists. */
interface CatalogSkill extends CachedSkill {
  source: Server;
  /** Settles when the last load that was asked for has ended. */
  queue: Promise<unknown>;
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

/** The skills that the user's MCP servers had when a session started. Its subagents share it. */
export class SkillCatalog {
  /** What the user should know about servers whose skills are missing. */
  readonly problems: string[] = [];
  /** Settles when the skills are listed, after little more than 5 seconds at most. Never rejects. */
  readonly ready: Promise<void>;
  private readonly cache: SkillCache;
  private readonly connector: Connector;
  private readonly skills = new Map<string, CatalogSkill>();
  /** Aborted by `close`. */
  private readonly closing = new AbortController();
  private pruning: Promise<void> | undefined;

  /** Starts to list the skills of all servers at once, without downloading them. */
  constructor(pi: PiEnvironment & { sessionId: string }, servers: readonly Server[]) {
    this.cache = new SkillCache(pi.agentDir, pi.sessionId);
    this.connector = new Connector(pi);
    this.ready = this.listAll(servers);
  }

  /** The SKILL.md files for Pi to list. */
  get skillFiles(): string[] {
    return [...this.skills.keys()].sort().map((name) => this.path(name, SKILL_FILE));
  }

  /** Whether this has a skill with this name in Pi. */
  has(name: string): boolean {
    return this.skills.has(name);
  }

  /** Returns the path of a file in the folder of a skill. */
  path(name: string, file: string): string {
    return join(this.cache.folder(this.get(name)), file);
  }

  /** The paths in a skill's folder that the server listed, SKILL.md first. */
  listedPaths(name: string): string[] {
    return this.get(name).entry.files.map(({ path }) => path);
  }

  /** Says which part of the cache an absolute path without links leads to, or undefined for a path elsewhere. */
  locate(path: string): CacheLocation | undefined {
    return this.cache.locate(path);
  }

  /** Returns the names of the skills whose files a text may refer to, and whether it names those of another session. */
  findInText(text: string): { names: string[]; hasOther: boolean } {
    const { hasOwn, hasOther } = this.cache.findSessions(text);
    const words = new Set(text.toLowerCase().match(/[a-z0-9-]+/g));
    return { names: hasOwn || hasOther ? [...this.skills.keys()].filter((name) => words.has(name)) : [], hasOther };
  }

  /**
   * Makes sure that a skill and its supporting files are on disk, downloaded if needed and checked in any case.
   *
   * @throws {SkillError} If that fails, with a message for the user and the model.
   */
  async load(name: string, signal?: AbortSignal): Promise<void> {
    const skill = this.get(name);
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

  private get(name: string): CatalogSkill {
    const skill = this.skills.get(name);
    if (!skill) throw new SkillError(`There is no skill "${name}".`);
    return skill;
  }

  private async listAll(servers: readonly Server[]): Promise<void> {
    const listings = await Promise.all(servers.map((server) => this.list(server)));
    if (this.closing.signal.aborted) return;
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
  pages: AsyncGenerator<unknown[], boolean>,
): Promise<{ entries: SkillEntry[]; problems: string[] }> {
  const entries = new Map<string, SkillEntry>();
  const problems: string[] = [];
  let skippedCount = 0;
  let page = await pages.next();
  while (!page.done) {
    for (const value of page.value) {
      try {
        const entry = parseEntry(value);
        if (entries.has(entry.uri)) throw new SkillError("the server listed it twice");
        entries.set(entry.uri, entry);
        // One more shows that there are too many.
        if (entries.size > MAX_SKILLS_PER_SERVER) break;
      } catch (error) {
        skippedCount++;
        if (problems.length < MAX_PROBLEMS_PER_SERVER) {
          problems.push(`${server}: skipped ${describeSkill(value)}: ${describeError(error)}`);
        }
      }
    }
    if (entries.size > MAX_SKILLS_PER_SERVER) break;
    page = await pages.next();
  }

  if (skippedCount > problems.length) {
    problems.push(`${server}: skipped ${skippedCount - problems.length} more skills`);
  }
  const available = [...entries.values()].slice(0, MAX_SKILLS_PER_SERVER);
  const isComplete = page.done && page.value && available.length === entries.size;
  if (!isComplete) problems.push(`${server}: only its first ${available.length} skills are available`);
  return { entries: available, problems };
}

/** Names a skill that may be invalid. An invalid name isn't shown, as it can hold anything. */
function describeSkill(value: unknown): string {
  const name = isRecord(value) && isRecord(value.frontmatter) ? value.frontmatter.name : undefined;
  return typeof name === "string" && /^[a-z0-9-]{1,64}$/.test(name) ? `"${name}"` : "a skill";
}
