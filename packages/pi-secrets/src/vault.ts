import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

/** The shortest value hidden from outputs; shorter ones would hide common words. */
export const MIN_SCRUB_LENGTH = 4;
// Lines of a multi-line value, such as a PEM key, stay hidden when an output reflows it.
const MIN_LINE_SCRUB_LENGTH = 16;

/**
 * Outcome of storing a value. "replaced": its name had a different one. "null-byte": refused, because an environment
 * variable can't hold it. "closed": refused, because the main session has ended.
 */
export type StoreResult = "stored" | "replaced" | "null-byte" | "closed";

/** Secrets shared by a main session and its subagents in the same process. */
export interface Vault {
  /** Stores a value under a name and hides it from outputs. Changes nothing when it refuses the value. */
  store(name: string, value: string): StoreResult;
  get(name: string): string | undefined;
  /** Every stored secret, as environment variables. */
  env(): Record<string, string>;
  /**
   * Replaces every value ever stored with `[secret:NAME]`, in text or in any text inside an object, keys included. An
   * object JSON.stringify converts, such as a class instance, becomes its JSON form if that held a value. Returns the
   * same object when nothing changed, as when scrubbing twice. Throws an error that quotes nothing if it fails: withhold
   * the value then.
   */
  scrub(text: string): string;
  scrub(value: JsonValue): JsonValue;
  scrub(value: unknown): unknown;
  /** Whether dialogs can open: the vault is open and its main session runs in the terminal app (`ctx.mode` is "tui"). */
  readonly hasTerminal: boolean;
  /**
   * Runs `show` with the terminal's UI once earlier dialogs have closed, even if one of them failed.
   * The signal given to `show` aborts when the caller's does or when the vault closes.
   * Returns undefined without running `show` if there is no terminal, or if that signal aborts while waiting.
   */
  withTerminal<T>(
    show: (ui: ExtensionUIContext, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  /** Shows the user an error the agent must not see. Does nothing if the main session has no UI. */
  notifyError(message: string): void;
}

/** One session's place in a vault. */
export interface Membership {
  vault: Vault;
  /** Whether the vault belongs to a parent session. */
  joined: boolean;
  /** Leaves the vault, and closes it if this session opened it. */
  leave(): void;
}

// Pi evaluates the extension once per session, so module variables aren't shared: the open vaults live on
// globalThis, under the ID of every session in them. Change the key's version when the Vault interface changes:
// a subagent may load another version of this package.
const REGISTRY_KEY = Symbol.for("@nat-e/pi-secrets/vaults/v2");
const registry = sharedRegistry();

function sharedRegistry(): Map<string, Vault> {
  const global = globalThis as { [REGISTRY_KEY]?: Map<string, Vault> };
  global[REGISTRY_KEY] ??= new Map();
  return global[REGISTRY_KEY];
}

/** Joins the parent session's vault, or opens a new one. */
export function enterVault(ctx: ExtensionContext): Membership {
  const id = ctx.sessionManager.getSessionId();
  // A fork's parentSession is a file path, which never matches a session ID.
  const parentId = ctx.sessionManager.getHeader()?.parentSession;
  const parentVault = parentId ? registry.get(parentId) : undefined;
  if (parentVault) {
    if (id) registry.set(id, parentVault);
    return {
      vault: parentVault,
      joined: true,
      leave() {
        // A resumed subagent may already have entered again under the same ID.
        if (registry.get(id) === parentVault) registry.delete(id);
      },
    };
  }

  const vault = new SharedVault(ctx);
  if (id) registry.set(id, vault);
  return {
    vault,
    joined: false,
    leave() {
      vault.close();
      for (const [memberId, open] of registry) {
        if (open === vault) registry.delete(memberId);
      }
    },
  };
}

class SharedVault implements Vault {
  private readonly values = new Map<string, string>();
  // Maps every text to hide to its placeholder. A value stays here even after its name gets a new one.
  private readonly hidden = new Map<string, string>();
  // Every placeholder an output can have. An output can be scrubbed twice, and a value matched inside a placeholder
  // would be revealed.
  private readonly placeholders = new Set<string>();
  // The texts to hide and the placeholders, by their first MIN_SCRUB_LENGTH characters, longest first. Built on first use.
  private matchesByStart?: Map<string, string[]>;
  // The main session's context, which throws once stale. Undefined once the vault is closed.
  private owner: ExtensionContext | undefined;
  private readonly closing = new AbortController();
  // Settles once every dialog requested so far has closed.
  private queue: Promise<void> = Promise.resolve();

  constructor(owner: ExtensionContext) {
    this.owner = owner;
  }

  get hasTerminal(): boolean {
    return this.owner?.mode === "tui";
  }

  store(name: string, value: string): StoreResult {
    if (!this.owner) return "closed";
    if (value.includes("\0")) return "null-byte";
    const previous = this.values.get(name);
    this.values.set(name, value);
    const lines = value.includes("\n")
      ? value
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length >= MIN_LINE_SCRUB_LENGTH)
      : [];
    const placeholder = `[secret:${name}]`;
    for (const part of [value, ...lines]) {
      if (part.length < MIN_SCRUB_LENGTH) continue;
      this.hidden.set(part, placeholder);
      this.placeholders.add(placeholder);
    }
    this.matchesByStart = undefined;
    return previous === undefined || previous === value ? "stored" : "replaced";
  }

  get(name: string): string | undefined {
    return this.values.get(name);
  }

  env(): Record<string, string> {
    return Object.fromEntries(this.values);
  }

  scrub(text: string): string;
  scrub(value: JsonValue): JsonValue;
  scrub(value: unknown): unknown;
  scrub(value: unknown): unknown {
    if (this.hidden.size === 0) return value;
    try {
      return this.scrubValue(value);
    } catch {
      // The original error can quote a secret.
      throw new Error("Scrubbing failed.");
    }
  }

  async withTerminal<T>(
    show: (ui: ExtensionUIContext, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    if (!this.hasTerminal) return undefined;
    const stop = signal ? AbortSignal.any([signal, this.closing.signal]) : this.closing.signal;

    // This dialog's turn ends after the previous one's, even if it stops waiting early.
    const previous = this.queue;
    let finish = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.queue = previous.then(() => finished);
    try {
      await untilAborted(previous, stop);
      const ui = this.owner?.ui;
      if (stop.aborted || !ui) return undefined;
      return await show(ui, stop);
    } finally {
      finish();
    }
  }

  notifyError(message: string): void {
    if (this.owner?.hasUI) this.owner.ui.notify(message, "error");
  }

  /** Erases the stored secrets, closes the dialogs and refuses new secrets. Values stay hidden. */
  close(): void {
    this.values.clear();
    this.closing.abort();
    this.owner = undefined;
  }

  private scrubValue(value: unknown): unknown {
    if (typeof value === "string") return this.scrubText(value);
    if (typeof value !== "object" || value === null) return value;
    // JSON writes binary data as numbers, never as text.
    if (ArrayBuffer.isView(value)) return value;
    if (hasToJson(value)) return this.scrubJsonForm(value);
    if (Array.isArray(value)) {
      const next = value.map((item) => this.scrubValue(item));
      return next.some((item, index) => !Object.is(item, value[index])) ? next : value;
    }
    if (!isPlainObject(value)) return this.scrubJsonForm(value);
    const entries = Object.entries(value);
    const next = entries.map(([key, item]) => [this.scrubText(key), this.scrubValue(item)] as const);
    const changed = next.some(([key, item], index) => key !== entries[index][0] || !Object.is(item, entries[index][1]));
    return changed ? Object.fromEntries(next) : value;
  }

  // Scrubs what Pi would save of an object that JSON.stringify converts, such as a URL or a class instance.
  private scrubJsonForm(value: object): unknown {
    const json = JSON.stringify(value);
    // Pi saves nothing of an object whose toJSON returns undefined.
    if (json === undefined) return value;
    const form: unknown = JSON.parse(json);
    const next = this.scrubValue(form);
    return Object.is(next, form) ? value : next;
  }

  // One pass, longest text first, so a value never matches inside a placeholder. Not a RegExp: V8 refuses one built from
  // a large value, and its error quotes them all.
  private scrubText(text: string): string {
    this.matchesByStart ??= groupByStart(new Set([...this.hidden.keys(), ...this.placeholders]));
    const pieces: string[] = [];
    let copied = 0;
    let position = 0;
    while (position + MIN_SCRUB_LENGTH <= text.length) {
      const candidates = this.matchesByStart.get(text.slice(position, position + MIN_SCRUB_LENGTH));
      const match = candidates?.find((candidate) => text.startsWith(candidate, position));
      if (match === undefined) {
        position++;
        continue;
      }
      const placeholder = this.hidden.get(match);
      if (placeholder !== undefined) {
        pieces.push(text.slice(copied, position), placeholder);
        copied = position + match.length;
      }
      position += match.length;
    }
    return copied === 0 ? text : pieces.join("") + text.slice(copied);
  }
}

/** Returns whether JSON.stringify replaces an object with the result of its toJSON method. */
function hasToJson(value: object): boolean {
  return "toJSON" in value && typeof value.toJSON === "function";
}

/** Returns whether an object is like those JSON.parse makes, including one from another realm, such as a sandbox. */
function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/** Groups values by their first MIN_SCRUB_LENGTH characters, longest first. */
function groupByStart(values: Iterable<string>): Map<string, string[]> {
  const longestFirst = [...values].sort((a, b) => b.length - a.length);
  return Map.groupBy(longestFirst, (value) => value.slice(0, MIN_SCRUB_LENGTH));
}

/** Resolves when `promise` settles or `signal` aborts. */
function untilAborted(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    promise.then(done, done);
  });
}
